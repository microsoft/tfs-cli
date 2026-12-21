import { CreationResult, createExtension } from "./create";
import { TfCommand } from "../../lib/tfcommand";
import args = require("../../lib/arguments");
import colors = require("colors");
import extBase = require("./default");
import publishUtils = require("./_lib/publish");
import trace = require("../../lib/trace");
import { GalleryApi } from "azure-devops-node-api/GalleryApi";
import { getBasicHandler } from "azure-devops-node-api/WebApi";
import { getMarketplaceOidcCredential, marketplaceUrl } from "./_lib/oidc";

export function getCommand(args: string[]): TfCommand<extBase.ExtensionArguments, ExtensionPublishResult> {
	return new ExtensionPublish(args);
}

export interface ExtensionCreateArguments {
	outputpath: string;
	root?: string;
	locRoot?: string;
	manifestglob?: string[];
	settings?: string;
	override?: any;
	publisher?: string;
	extensionid?: string;
	bypassscopecheck?: boolean;
	bypassvalidation?: boolean;
}

export interface ExtensionPublishArguments {}

export interface ExtensionPublishResult {
	packaged: string;
	published: boolean;
	shared: string[];
}

export class ExtensionPublish extends extBase.ExtensionBase<ExtensionPublishResult> {
	protected description = "Publish a Visual Studio Marketplace Extension.";
	protected serverCommand = true;

	protected getHelpArgs(): string[] {
		return [
			"root",
			"manifestJs",
			"env",
			"manifests",
			"manifestGlobs",
			"json5",
			"override",
			"overridesFile",
			"bypassScopeCheck",
			"bypassValidation",
			"publisher",
			"extensionId",
			"outputPath",
			"locRoot",
			"vsix",
			"shareWith",
			"noWaitValidation",
			"metadataOnly",
		];
	}

	protected setCommandArgs(): void {
		super.setCommandArgs();
		this.commandArgs.authType.description = "Method of authentication ('pat', 'basic', or 'oidc' for GitHub Actions Trusted Publishing).";
		this.registerCommandArgument(
			"serviceUrl",
			"Market URL",
			"URL to the VSS Marketplace.",
			args.StringArgument,
			async () => ((await this.usesOidc()) ? [marketplaceUrl] : extBase.ExtensionBase.getMarketplaceUrl()),
		);
	}

	private async usesOidc(): Promise<boolean> {
		return (await this.commandArgs.authType.val(true))?.toLowerCase() === "oidc";
	}

	protected async initializeConnection(): Promise<void> {
		if (!(await this.usesOidc())) {
			return super.initializeConnection();
		}

		const { token, username, password, serviceUrl } = this.commandArgs;
		if ([token, username, password].some(arg => !arg.hasDefaultValue)) {
			throw new Error("--auth-type oidc cannot be combined with --token, --username, or --password.");
		}
		const url = await serviceUrl.val(true);
		if (url !== marketplaceUrl && url !== `${marketplaceUrl}/`) {
			throw new Error(`--auth-type oidc requires the public Marketplace URL (${marketplaceUrl}).`);
		}
	}

	public async exec(): Promise<ExtensionPublishResult> {
		const oidc = await this.usesOidc();
		let galleryApi = oidc ? undefined : await this.getGalleryApi();
		let result = <ExtensionPublishResult>{};

		const publishSettings = await this.getPublishSettings();

		let extensionCreatePromise: Promise<string>;
		if (publishSettings.vsixPath) {
			result.packaged = null;
		} else {
			// Run two async operations in parallel and destructure the result.
			const [mergeSettings, packageSettings] = await Promise.all([this.getMergeSettings(), this.getPackageSettings()]);
			const createdExtension = await createExtension(mergeSettings, packageSettings);
			result.packaged = createdExtension.path;
			publishSettings.vsixPath = createdExtension.path;
		}
		let extInfo: publishUtils.CoreExtInfo;
		if (oidc) {
			extInfo = await publishUtils.GalleryBase.getExtInfo(publishSettings);
			const credential = await getMarketplaceOidcCredential(extInfo.publisher);
			// Gallery accepts the exchanged credential in the same form as a PAT, not as the GitHub ID token.
			galleryApi = new GalleryApi(marketplaceUrl, [getBasicHandler("OAuth", credential)], { allowRedirects: false });
		}
		const packagePublisher = new publishUtils.PackagePublisher(publishSettings, galleryApi, extInfo);
		const publishedExtension = await packagePublisher.publish();
		result.published = true;
		if (publishSettings.shareWith && publishSettings.shareWith.length >= 0) {
			const sharingMgr = new publishUtils.SharingManager(publishSettings, galleryApi);
			await sharingMgr.shareWith(publishSettings.shareWith);
			result.shared = publishSettings.shareWith;
		} else {
			result.shared = null;
		}
		return result;
	}

	protected friendlyOutput(data: ExtensionPublishResult): void {
		trace.info(colors.green("\n=== Completed operation: publish extension ==="));
		let packagingStr = data.packaged ? colors.green(data.packaged) : colors.yellow("not packaged (existing package used)");
		let publishingStr = data.published ? colors.green("success") : colors.yellow("???");
		let sharingStr = data.shared
			? "shared with " + data.shared.map(s => colors.green(s)).join(", ")
			: colors.yellow("not shared (use --share-with to share)");
		trace.info(" - Packaging: %s", packagingStr);
		trace.info(" - Publishing: %s", publishingStr);
		trace.info(" - Sharing: %s", sharingStr);
	}
}
