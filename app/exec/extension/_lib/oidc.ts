const marketplaceAudience = "marketplace.visualstudio.com";
export const marketplaceUrl = `https://${marketplaceAudience}`;

export async function getMarketplaceOidcCredential(publisherName: string): Promise<string> {
	const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (!requestUrl || !requestToken) {
		throw new Error("GitHub Actions OIDC credentials are unavailable. Grant the publish job 'id-token: write' permission.");
	}

	let url: URL;
	try {
		url = new URL(requestUrl);
	} catch {
		throw new Error("GitHub Actions provided an invalid ACTIONS_ID_TOKEN_REQUEST_URL.");
	}
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("GitHub Actions must provide an HTTPS OIDC request URL without credentials.");
	}
	url.searchParams.set("audience", marketplaceAudience);

	const idToken = await requestTokenField(url.href, "GitHub Actions ID token request", "value", {
		headers: { Authorization: `Bearer ${requestToken}` },
	});

	return requestTokenField(
		`${marketplaceUrl}/_apis/gallery/token?api-version=7.2-preview.1`,
		"Marketplace OIDC token exchange (check the publisher's Trusted Publishing policy)",
		"credential",
		{
			method: "POST",
			headers: { Authorization: `FederatedToken ${idToken}`, "Content-Type": "application/json", "User-Agent": "tfx-cli" },
			body: JSON.stringify({ publisherName }),
		},
	);
}

async function requestTokenField(url: string, operation: string, field: string, init: RequestInit): Promise<string> {
	let response: Response;
	try {
		response = await fetch(url, {
			...init,
			headers: { Accept: "application/json", ...init.headers },
			redirect: "error",
			signal: AbortSignal.timeout(30000),
		});
	} catch {
		throw new Error(`${operation} failed to connect or complete.`);
	}
	if (!response.ok) {
		throw new Error(`${operation} failed (HTTP ${response.status}).`);
	}

	let result: Record<string, unknown>;
	try {
		result = await response.json();
	} catch {
		throw new Error(`${operation} returned invalid JSON.`);
	}
	const token = result?.[field];
	if (typeof token !== "string" || !token.trim()) {
		throw new Error(`${operation} returned no usable ${field === "credential" ? "session credential" : "ID token"}.`);
	}
	return token;
}
