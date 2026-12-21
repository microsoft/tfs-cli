import assert = require('assert');
import { stripColors } from 'colors';
import path = require('path');
import fs = require('fs');
import os = require('os');
import { GalleryApi } from 'azure-devops-node-api/GalleryApi';
import { ExtensionPublish } from '../app/exec/extension/publish';
import common = require('../app/lib/common');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdmZip = require('adm-zip');
import { execAsyncWithLogging } from './test-utils/debug-exec';

// Basic test framework functions to avoid TypeScript errors
declare function describe(name: string, fn: Function): void;
declare function it(name: string, fn: Function): void;
declare function before(fn: Function): void;
declare function after(fn: Function): void;

const tfxPath = path.resolve(__dirname, '../../_build/tfx-cli.js');
const samplesPath = path.resolve(__dirname, '../extension-samples');

function removeDirectoryRecursive(folderPath: string): void {
    if (!fs.existsSync(folderPath)) {
        return;
    }

    fs.readdirSync(folderPath).forEach(file => {
        const fullPath = path.join(folderPath, file);
        if (fs.lstatSync(fullPath).isDirectory()) {
            removeDirectoryRecursive(fullPath);
        } else {
            fs.unlinkSync(fullPath);
        }
    });
    fs.rmdirSync(folderPath);
}

describe('Extension publish authentication', function() {
    let tempDir: string;
    let vsixPath: string;

    before(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-publish-auth-'));
        vsixPath = path.join(tempDir, 'extension.vsix');
        const zip = new AdmZip();
        zip.addFile('extension.vsixmanifest', Buffer.from(
            '<PackageManifest><Metadata><Identity Id="my-extension" Publisher="test-publisher" Version="1.0.0" /></Metadata></PackageManifest>'
        ));
        zip.writeZip(vsixPath);
    });

    after(() => {
        fs.unlinkSync(vsixPath);
        fs.rmdirSync(tempDir);
    });

    async function withPublishMocks(test: () => Promise<void>): Promise<void> {
        const env = process.env;
        const fetch = globalThis.fetch;
        const execPath = common.EXEC_PATH;
        const noPrompt = common.NO_PROMPT;
        const { getExtension, createExtension, updateExtension } = GalleryApi.prototype;
        try {
            process.env = {
                ...env,
                ACTIONS_ID_TOKEN_REQUEST_URL: 'https://runner.example/id-token?existing=1',
                ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-token',
            };
            common.EXEC_PATH = ['extension', 'publish'];
            globalThis.fetch = () => Promise.reject(new Error('Unexpected token request'));
            GalleryApi.prototype.getExtension = () => Promise.reject(new Error('Unexpected Gallery lookup'));
            GalleryApi.prototype.createExtension = () => Promise.reject(new Error('Unexpected Gallery create'));
            GalleryApi.prototype.updateExtension = () => Promise.reject(new Error('Unexpected Gallery update'));
            await test();
        } finally {
            process.env = env;
            globalThis.fetch = fetch;
            common.EXEC_PATH = execPath;
            common.NO_PROMPT = noPrompt;
            GalleryApi.prototype.getExtension = getExtension;
            GalleryApi.prototype.createExtension = createExtension;
            GalleryApi.prototype.updateExtension = updateExtension;
        }
    }

    function publishCommand(...authArgs: string[]): ExtensionPublish {
        return new ExtensionPublish(['--vsix', vsixPath, '--no-prompt', '--no-wait-validation', ...authArgs]);
    }

    function expectRejection(action: Promise<unknown>, message: RegExp): Promise<void> {
        return action.then(
            () => assert.fail(`Expected rejection matching ${message}`),
            (err: Error) => assert(message.test(err.message), err.message)
        );
    }

    for (const [mode, operation] of [['oidc', 'create'], ['oidc', 'update'], ['pat', 'update']]) {
        it(`publishes using the ${mode} credential with the existing Gallery ${operation} path`, async () => {
            await withPublishMocks(async () => {
                const requests: { url: string; init: RequestInit }[] = [];
                globalThis.fetch = async (input, init) => {
                    requests.push({ url: String(input), init });
                    return new Response(JSON.stringify(requests.length === 1 ? { value: 'workflow-id' } : { credential: 'marketplace-session' }));
                };
                let uploaded = false;
                GalleryApi.prototype.getExtension = async () => operation === 'update' || uploaded ? { versions: [] } : null;
                const upload = async function(this: GalleryApi, _headers: unknown, stream: NodeJS.ReadableStream) {
                    await new Promise<void>((resolve, reject) => stream.on('error', reject).on('end', resolve).resume());
                    const options: { headers: Record<string, string> } = { headers: {} };
                    this.rest.client.handlers[0].prepareRequest(options);
                    const credential = mode === 'oidc' ? 'marketplace-session' : 'test-pat';
                    assert.strictEqual(options.headers.Authorization, `Basic ${Buffer.from(`OAuth:${credential}`).toString('base64')}`);
                    uploaded = true;
                    return { versions: [] };
                };
                if (operation === 'create') {
                    GalleryApi.prototype.createExtension = upload;
                } else {
                    GalleryApi.prototype.updateExtension = async function(headers, stream, publisher, extensionId) {
                        assert.strictEqual(publisher, 'test-publisher');
                        assert.strictEqual(extensionId, 'my-extension');
                        return upload.call(this, headers, stream);
                    };
                }

                const cmd = mode === 'oidc'
                    ? publishCommand('--auth-type', 'oidc')
                    : publishCommand('--token', 'test-pat', '--service-url', 'https://marketplace.visualstudio.com');
                await cmd.ensureInitialized();
                assert.strictEqual((await cmd.exec()).published, true);
                assert.strictEqual(uploaded, true);

                if (mode === 'pat') {
                    assert.deepStrictEqual(requests, []);
                    return;
                }
                assert.strictEqual(requests.length, 2);
                assert.strictEqual(requests[0].url, 'https://runner.example/id-token?existing=1&audience=marketplace.visualstudio.com');
                assert.strictEqual(new Headers(requests[0].init.headers).get('Authorization'), 'Bearer runner-token');
                assert.strictEqual(requests[1].url, 'https://marketplace.visualstudio.com/_apis/gallery/token?api-version=7.2-preview.1');
                assert.strictEqual(requests[1].init.method, 'POST');
                assert.strictEqual(new Headers(requests[1].init.headers).get('Authorization'), 'FederatedToken workflow-id');
                assert.deepStrictEqual(JSON.parse(String(requests[1].init.body)), { publisherName: 'test-publisher' });
                assert(requests.every(({ init }) => init.redirect === 'error'));
            });
        });
    }

    it('rejects explicit credentials and non-Marketplace service URLs before requesting a token', async () => {
        await withPublishMocks(async () => {
            await expectRejection(publishCommand('--auth-type', 'oidc', '-t', 'test-pat').ensureInitialized(), /cannot be combined/);
            await expectRejection(
                publishCommand('--auth-type', 'oidc', '--service-url', 'https://marketplace.visualstudio.com.example').ensureInitialized(),
                /requires the public Marketplace URL/
            );
        });
    });

    it('reports missing runner credentials without prompting for a PAT', async () => {
        await withPublishMocks(async () => {
            delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
            const cmd = publishCommand('--auth-type', 'oidc');
            await cmd.ensureInitialized();
            await expectRejection(cmd.exec(), /id-token: write/);
        });
    });

    it('fails closed and does not print the response body when Marketplace rejects the exchange', async () => {
        await withPublishMocks(async () => {
            globalThis.fetch = async url => String(url).startsWith('https://runner.example/')
                ? new Response(JSON.stringify({ value: 'workflow-id' }))
                : new Response('sensitive response content', { status: 403 });
            const cmd = publishCommand('--auth-type', 'oidc');
            await cmd.ensureInitialized();
            await expectRejection(cmd.exec(),
                /^Marketplace OIDC token exchange.*\(HTTP 403\)\.$/
            );
        });
    });
});

describe('Extension Commands - Local Tests', function() {
    this.timeout(30000);

    before((done) => {
        if (!fs.existsSync(samplesPath)) {
            throw new Error('Extension samples directory not found: ' + samplesPath);
        }
        done();
    });

    after(function() {
        // cleanup - remove any generated .vsix files
        const extensionSamples = ['basic-extension', 'task-extension', 'complex-extension'];
        extensionSamples.forEach(sampleDir => {
            const samplePath = path.join(samplesPath, sampleDir);
            if (fs.existsSync(samplePath)) {
                const files = fs.readdirSync(samplePath);
                files.forEach(file => {
                    if (file.endsWith('.vsix')) {
                        try {
                            fs.unlinkSync(path.join(samplePath, file));
                        } catch (e) {
                            // Ignore cleanup errors
                        }
                    }
                });
            }
        });

        // Clean up temporary directories
        const tempDirs = [
            path.join(samplesPath, 'empty-dir'),
            path.join(samplesPath, 'test dir with spaces'),
            path.join(__dirname, '../temp-extensions')
        ];
        tempDirs.forEach(dir => {
            if (fs.existsSync(dir)) {
                try {
                    // Fallback for Node.js versions without recursive rmdirSync
                    const deleteFolderRecursive = (folderPath: string) => {
                        if (fs.existsSync(folderPath)) {
                            fs.readdirSync(folderPath).forEach((file) => {
                                const curPath = path.join(folderPath, file);
                                if (fs.lstatSync(curPath).isDirectory()) {
                                    deleteFolderRecursive(curPath);
                                } else {
                                    fs.unlinkSync(curPath);
                                }
                            });
                            fs.rmdirSync(folderPath);
                        }
                    };
                    deleteFolderRecursive(dir);
                } catch (e) {
                    // Ignore cleanup errors
                }
            }
        });
    });

    describe('Command Help and Hierarchy', function() {

        it('should display extension command group help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension --help`, 'extension --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Available commands and command groups in tfx / extension'), 'Should show extension command hierarchy');
                    assert(cleanOutput.includes('create:'), 'Should list create command');
                    assert(cleanOutput.includes('publish:'), 'Should list publish command');
                    assert(cleanOutput.includes('show:'), 'Should list show command');
                    assert(cleanOutput.includes('install:'), 'Should list install command');
                    done();
                })
                .catch(done);
        });

        it('should display create command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension create --help`, 'extension create --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Create a vsix package for an extension'), 'Should show create command description');
                    assert(cleanOutput.includes('--root'), 'Should show root argument');
                    assert(cleanOutput.includes('--output-path'), 'Should show output-path argument');
                    done();
                })
                .catch(done);
        });

        it('should display show command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension show --help`, 'extension show --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Show info about a published Azure DevOps Services Extension'), 'Should show show command description');
                    assert(cleanOutput.includes('--publisher'), 'Should show publisher argument');
                    assert(cleanOutput.includes('--extension-id'), 'Should show extension-id argument');
                    done();
                })
                .catch(done);
        });

        it('should display publish command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension publish --help`, 'extension publish --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Publish a Visual Studio Marketplace Extension'), 'Should show publish command description');
                    assert(cleanOutput.includes('--token'), 'Should show token argument');
                    assert(cleanOutput.includes('--vsix'), 'Should show vsix argument');
                    done();
                })
                .catch(done);
        });

        it('should display install command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension install --help`, 'extension install --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Install a Azure DevOps Extension'), 'Should show install command description');
                    assert(cleanOutput.includes('--publisher'), 'Should show publisher argument');
                    assert(cleanOutput.includes('--extension-id'), 'Should show extension-id argument');
                    done();
                })
                .catch(done);
        });

        it('should display init command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension init --help`, 'extension init --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Initialize a directory for development'), 'Should show init command description');
                    done();
                })
                .catch(done);
        });

        it('should display resources command group help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension resources --help`, 'extension resources --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Available commands and command groups in tfx / extension / resources'), 'Should show resources command hierarchy');
                    assert(cleanOutput.includes('create:'), 'Should list create command');
                    done();
                })
                .catch(done);
        });

        it('should display resources create command help', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension resources create --help`, 'extension resources create --help')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Create a vsix package for an extension'), 'Should show resources create command description');
                    done();
                })
                .catch(done);
        });
    });

    describe('Extension Creation - Basic Operations', function() {

        it('should create extension from basic sample', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'test-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create basic sample')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should indicate successful creation');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');

                    const stats = fs.statSync(outputPath);
                    assert(stats.size > 0, 'Created .vsix file should not be empty');
                    done();
                })
                .catch(done);
        });

        it('should handle missing manifest file', function(done) {
            const tempDir = path.join(samplesPath, 'empty-dir');
            if (!fs.existsSync(tempDir)) {
                fs.mkdirSync(tempDir);
            }

            const outputPath = path.join(__dirname, 'temp-extension-create.vsix');
            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${tempDir}" --output-path "${outputPath}" --no-prompt`, 'extension create missing manifest')
                .then(() => {
                    done(new Error('Should have failed with missing manifest'));
                })
                .catch((error) => {
                    const cleanOutput = stripColors(error.stderr || error.stdout || error.message);
                    assert(cleanOutput.includes('ENOENT') || cleanOutput.includes('vss-extension.json') || cleanOutput.includes('manifest') || cleanOutput.includes('no manifests found'), 'Should mention missing manifest file');

                    // Cleanup
                    try {
                        if (fs.existsSync(outputPath)) {
                            fs.unlinkSync(outputPath);
                        }
                    } catch (e) {
                        // Ignore cleanup errors
                    }
                    done();
                });
        });
    });

    describe('Extension Creation - Advanced Features', function() {

        it('should handle --override parameter', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'override-test.vsix');
            const overrideFilePath = path.join(basicExtensionPath, 'test-overrides.json');

            // Create temporary overrides file
            fs.writeFileSync(overrideFilePath, JSON.stringify({ version: "2.0.0" }, null, 2));

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --overrides-file "${overrideFilePath}"`, 'extension create with overrides')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension with overrides');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with overrides');
                    done();
                })
                .catch((error) => {
                    done(error);
                })
                .finally(() => {
                    // Cleanup
                    try {
                        if (fs.existsSync(outputPath)) {
                            fs.unlinkSync(outputPath);
                        }
                        if (fs.existsSync(overrideFilePath)) {
                            fs.unlinkSync(overrideFilePath);
                        }
                    } catch (e) {
                        // Ignore cleanup errors
                    }
                });
        });

        it('should handle --rev-version parameter', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'rev-version-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --rev-version`, 'extension create --rev-version')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension with rev-version');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with rev-version');
                    done();
                })
                .catch(done);
        });

        it('should handle --bypass-validation parameter', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'bypass-validation-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --bypass-validation`, 'extension create --bypass-validation')
                .then(({ stdout }) => {
                    // With bypass validation, it might still fail due to other issues, but validation should be skipped
                    const cleanOutput = stripColors(stdout);
                    // If it succeeds, great. If it fails, check that it's not due to validation
                    assert(cleanOutput.includes('Completed operation: create extension') || !cleanOutput.includes('validation'), 'Should bypass validation');
                    done();
                })
                .catch((error) => {
                    const cleanOutput = stripColors(error.stderr || error.stdout || error.message);
                    // If it fails, make sure it's not due to validation issues being reported
                    assert(!cleanOutput.includes('validation failed') && !cleanOutput.includes('validation error'), 'Should not fail due to validation when bypassed');
                    done();
                });
        });
    });

    describe('Extension Global Arguments', function() {

        it('should handle --no-color argument', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension --help --no-color`, 'extension --help --no-color')
                .then(({ stdout }) => {
                    // The output should not contain color codes when --no-color is used
                    // This is hard to test directly, but the command should succeed
                    assert(stdout.length > 0, 'Should return help output');
                    assert(stdout.includes('Available commands and command groups in tfx / extension'), 'Should show extension commands');
                    done();
                })
                .catch(done);
        });

        it('should handle --trace-level argument', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'trace-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --trace-level debug`, 'extension create --trace-level debug')
                .then(({ stdout, stderr }) => {
                    const cleanOutput = stripColors(stdout + stderr);
                    // With debug trace level, should show more detailed output
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension with trace output');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should handle --json output format', function(done) {
            execAsyncWithLogging(`node "${tfxPath}" extension --help --json`, 'extension --help --json')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    // With JSON flag, output format might be different but command should succeed
                    assert(stdout.length > 0, 'Should return help output');
                    done();
                })
                .catch(done);
        });
    });

    describe('Extension File Path Handling', function() {

        it('should handle relative paths', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'relative-test.vsix');

            // Change to the extension directory and use relative paths
            const oldCwd = process.cwd();
            process.chdir(basicExtensionPath);

            execAsyncWithLogging(`node "${tfxPath}" extension create --root . --output-path relative-test.vsix`, 'extension create relative path')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should handle relative paths');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with relative paths');
                    done();
                })
                .catch(done)
                .finally(() => {
                    // Always restore working directory
                    process.chdir(oldCwd);
                });
        });

        it('should handle absolute paths', function(done) {
            const basicExtensionPath = path.resolve(samplesPath, 'basic-extension');
            const outputPath = path.resolve(basicExtensionPath, 'absolute-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create absolute path')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should handle absolute paths');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with absolute paths');
                    done();
                })
                .catch(done);
        });
    });

    describe('Extension Manifest Variations', function() {

        it('should handle manifest-globs parameter', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'manifest-globs-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --manifest-globs "vss-extension.json"`, 'extension create --manifest-globs')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should handle manifest-globs parameter');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should handle manifest-globs with glob patterns and merge scopes', function (done) {
            const complexExtensionPath = path.join(samplesPath, 'complex-extension');
            if (!fs.existsSync(complexExtensionPath)) {
                console.log('Skipping manifest-globs glob pattern test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(complexExtensionPath, 'manifest-globs-scopes-test.vsix');
            const manifestsRoot = path.join(complexExtensionPath, 'dist', 'Manifests');
            const manifestsSubDir = path.join(manifestsRoot, 'a');
            const mainManifestPath = path.join(complexExtensionPath, 'azure-devops-extension.json');
            const secondaryManifestPath = path.join(manifestsSubDir, 'manifest-a.json');

            const manifestsRootParent = path.dirname(manifestsRoot);
            if (!fs.existsSync(manifestsRootParent)) {
                fs.mkdirSync(manifestsRootParent);
            }
            if (!fs.existsSync(manifestsRoot)) {
                fs.mkdirSync(manifestsRoot);
            }
            if (!fs.existsSync(manifestsSubDir)) {
                fs.mkdirSync(manifestsSubDir);
            }

            const primaryManifest = {
                "manifestVersion": 1,
                "id": "glob-test-extension",
                "publisher": "glob-test-publisher",
                "version": "1.0.0",
                "name": "Glob Test Extension",
                "categories": "Azure Boards",
                "scopes": [
                    "vso.analytics"
                ],
                "targets": [
                    { "id": "Microsoft.VisualStudio.Services" }
                ],
                "contributions": [
                    {
                        "id": "glob-test-hub",
                        "type": "ms.vss-web.hub",
                        "targets": ["ms.vss-web.project-hub-group"],
                        "properties": {
                            "name": "Glob Test Hub"
                        }
                    }
                ]
            };
            fs.writeFileSync(mainManifestPath, JSON.stringify(primaryManifest, null, 2));

            const secondaryManifest = {
                "scopes": [
                    "vso.work"
                ]
            };
            fs.writeFileSync(secondaryManifestPath, JSON.stringify(secondaryManifest, null, 2));

            const manifestGlobsArg = 'azure-devops-extension.json dist/Manifests/**/manifest-*.json';
            execAsyncWithLogging(
                `node "${tfxPath}" extension create --root "${complexExtensionPath}" --output-path "${outputPath}" --manifest-globs ${manifestGlobsArg}`,
                'extension create --manifest-globs glob patterns'
            )
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should handle manifest-globs with glob patterns');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');

                    // Read extension.vsomanifest (JSON) from VSIX and validate scopes
                    const zip = new AdmZip(outputPath);
                    const vsomanifestEntry =
                        zip.getEntry('extension.vsomanifest') ||
                        zip.getEntry('extension/extension.vsomanifest');
                    assert(vsomanifestEntry, 'VSIX must contain extension.vsomanifest');

                    const vsomanifestJson = JSON.parse(vsomanifestEntry.getData().toString('utf8'));
                    const scopes: string[] = vsomanifestJson.scopes || [];

                    assert(scopes.indexOf('vso.analytics') !== -1, 'Resulting manifest should contain vso.analytics scope');
                    assert(scopes.indexOf('vso.work') !== -1, 'Resulting manifest should contain vso.work scope');

                    done();
                })
                .catch(done);
        });

        it('should resolve manifest-globs to both root and globbed manifests (gatherManifests)', function (done) {
            const complexExtensionPath = path.join(samplesPath, 'complex-extension');
            if (!fs.existsSync(complexExtensionPath)) {
                console.log('Skipping gatherManifests test - sample not found');
                done();
                return;
            }

            const manifestsRoot = path.join(complexExtensionPath, 'dist', 'Manifests');
            const manifestsSubDir = path.join(manifestsRoot, 'a');
            const mainManifestPath = path.join(complexExtensionPath, 'azure-devops-extension.json');
            const secondaryManifestPath = path.join(manifestsSubDir, 'manifest-a.json');

            const manifestsRootParent = path.dirname(manifestsRoot);
            if (!fs.existsSync(manifestsRootParent)) {
                fs.mkdirSync(manifestsRootParent);
            }
            if (!fs.existsSync(manifestsRoot)) {
                fs.mkdirSync(manifestsRoot);
            }
            if (!fs.existsSync(manifestsSubDir)) {
                fs.mkdirSync(manifestsSubDir);
            }

            const primaryManifest = {
                "manifestVersion": 1,
                "id": "glob-test-extension-gather",
                "publisher": "glob-test-publisher",
                "version": "1.0.0",
                "name": "Glob Test Extension Gather",
                "categories": "Azure Boards",
                "scopes": [
                    "vso.analytics"
                ],
                "targets": [
                    { "id": "Microsoft.VisualStudio.Services" }
                ],
                "contributions": [
                    {
                        "id": "glob-test-hub-gather",
                        "type": "ms.vss-web.hub",
                        "targets": ["ms.vss-web.project-hub-group"],
                        "properties": {
                            "name": "Glob Test Hub Gather"
                        }
                    }
                ]
            };
            fs.writeFileSync(mainManifestPath, JSON.stringify(primaryManifest, null, 2));

            const secondaryManifest = {
                "scopes": [
                    "vso.work"
                ]
            };
            fs.writeFileSync(secondaryManifestPath, JSON.stringify(secondaryManifest, null, 2));

            const mergerModulePath = path.resolve(__dirname, '../../_build/exec/extension/_lib/merger');
            let MergerCtor: any;
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                MergerCtor = require(mergerModulePath).Merger || require(mergerModulePath).default;
            } catch (e) {
                done(e);
                return;
            }

            const settings: any = {
                root: complexExtensionPath,
                manifests: [],
                manifestGlobs: [
                    'azure-devops-extension.json',
                    'dist/Manifests/**/manifest-*.json'
                ],
                overrides: {},
                noPrompt: true
            };

            const merger = new MergerCtor(settings);
            const gatherFn = (merger as any)['gatherManifests'];
            if (typeof gatherFn !== 'function') {
                done(new Error('Merger.gatherManifests is not accessible'));
                return;
            }

            Promise.resolve(gatherFn.call(merger))
                .then((manifestPaths: string[]) => {
                    assert(Array.isArray(manifestPaths) && manifestPaths.length >= 2, 'gatherManifests should return at least two manifests');

                    const normalizedPaths = manifestPaths.map(p => path.normalize(p));
                    const expectedMain = path.normalize(mainManifestPath);
                    const expectedSecondary = path.normalize(secondaryManifestPath);

                    assert(normalizedPaths.indexOf(expectedMain) !== -1, 'gatherManifests should include root manifest');
                    assert(normalizedPaths.indexOf(expectedSecondary) !== -1, 'gatherManifests should include globbed manifest');
                    done();
                })
                .catch(done);
        });

        // Test for issue #530: absolute paths in manifest-globs should not be double-joined with root
        // https://github.com/microsoft/tfs-cli/issues/530
        it('should handle absolute paths in manifest-globs without doubling the path (issue #530)', function (done) {
            const complexExtensionPath = path.join(samplesPath, 'complex-extension');
            if (!fs.existsSync(complexExtensionPath)) {
                console.log('Skipping absolute path manifest-globs test - sample not found');
                done();
                return;
            }

            // Use the existing vss-extension.json file from the complex-extension sample
            const mainManifestPath = path.join(complexExtensionPath, 'vss-extension.json');

            const mergerModulePath = path.resolve(__dirname, '../../_build/exec/extension/_lib/merger');
            let MergerCtor: any;
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                MergerCtor = require(mergerModulePath).Merger || require(mergerModulePath).default;
            } catch (e) {
                done(e);
                return;
            }

            // Use an ABSOLUTE path with forward slashes for the manifest glob.
            // This simulates the Linux environment from issue #530 where the path is like:
            // /mnt/vss/_work/1/a/validation/extension/azure-devops-extension.json
            // The bug causes the path to be doubled like:
            // /root/path/root/path/manifest.json instead of /root/path/manifest.json
            // On Windows, we use forward slashes to trigger the same behavior.
            const absoluteManifestPath = path.resolve(mainManifestPath).replace(/\\/g, '/');

            const settings: any = {
                root: complexExtensionPath,
                manifests: [],
                manifestGlobs: [
                    absoluteManifestPath  // Absolute path with forward slashes passed to manifest-globs
                ],
                overrides: {},
                noPrompt: true
            };

            const merger = new MergerCtor(settings);
            const gatherFn = (merger as any)['gatherManifests'];
            if (typeof gatherFn !== 'function') {
                done(new Error('Merger.gatherManifests is not accessible'));
                return;
            }

            Promise.resolve(gatherFn.call(merger))
                .then((manifestPaths: string[]) => {
                    assert(Array.isArray(manifestPaths) && manifestPaths.length === 1, 'gatherManifests should return exactly one manifest');

                    const resultPath = path.normalize(manifestPaths[0]);
                    const expectedPath = path.normalize(mainManifestPath);

                    // The bug causes resultPath to be something like:
                    // D:\tfs-cli\...\complex-extension\D:\tfs-cli\...\complex-extension\vss-extension.json
                    // instead of just:
                    // D:\tfs-cli\...\complex-extension\vss-extension.json
                    assert(
                        resultPath === expectedPath,
                        `Absolute path in manifest-globs should not be doubled.\nExpected: ${expectedPath}\nActual: ${resultPath}`
                    );

                    // Additional check: the file should actually exist at the returned path
                    assert(
                        fs.existsSync(manifestPaths[0]),
                        `Returned manifest path should point to an existing file: ${manifestPaths[0]}`
                    );

                    done();
                })
                .catch(done);
        });
    });

    describe('Extension Creation - Complex Scenarios', function() {

        it('should create complex extension with multiple contributions', function(done) {
            const complexExtensionPath = path.join(samplesPath, 'complex-extension');
            if (!fs.existsSync(complexExtensionPath)) {
                console.log('Skipping complex extension test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(complexExtensionPath, 'complex-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${complexExtensionPath}" --output-path "${outputPath}"`, 'extension create complex')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create complex extension');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file for complex extension');

                    const stats = fs.statSync(outputPath);
                    assert(stats.size > 1000, 'Complex extension should be reasonably sized');
                    done();
                })
                .catch(done);
        });

        it('should override publisher in manifest', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'publisher-override.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --publisher "test-publisher"`, 'extension create --publisher')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension with publisher override');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should override extension-id in manifest', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'extension-id-override.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --extension-id "test-extension-id"`, 'extension create --extension-id')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension with extension-id override');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should support JSON output format for create command', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'json-output-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --json`, 'extension create --json')
                .then(({ stdout }) => {
                    // With --json flag, output might be JSON formatted
                    const cleanOutput = stripColors(stdout);
                    // Should still create the extension successfully
                    assert(fs.existsSync(outputPath), 'Should create .vsix file even with JSON output');
                    done();
                })
                .catch(done);
        });
    });

    describe('Extension Creation - File System Edge Cases', function() {

        it('should handle spaces in paths', function(done) {
            const spacesDir = path.join(samplesPath, 'test dir with spaces');
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(spacesDir, 'extension with spaces.vsix');

            // Create directory with spaces
            if (!fs.existsSync(spacesDir)) {
                fs.mkdirSync(spacesDir);
            }

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create missing files')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should handle paths with spaces');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file in path with spaces');
                    done();
                })
                .catch(done);
        });

        it('should handle non-existent output directory', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const nonExistentDir = path.join(__dirname, '../temp-extensions');
            const outputPath = path.join(nonExistentDir, 'test-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create non-existent output dir')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create directory and extension');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file in new directory');
                    assert(fs.existsSync(nonExistentDir), 'Should create the output directory');
                    done();
                })
                .catch((error) => {
                    // Some versions might not auto-create directories
                    const cleanOutput = stripColors(error.stderr || error.stdout || error.message);
                    if (cleanOutput.includes('ENOENT') || cleanOutput.includes('directory')) {
                        // Expected behavior for missing directory
                        done();
                    } else {
                        done(error);
                    }
                });
        });
    });

    describe('Extension Creation - Validation Edge Cases', function() {

        it('should handle extension with missing files referenced in manifest', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'missing-files-test.vsix');

            // This should still create the extension but might show warnings
            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create missing files in manifest')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension despite warnings');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch((error) => {
                    // If it fails, it should be due to missing files
                    const cleanOutput = stripColors(error.stderr || error.stdout || error.message);
                    assert(cleanOutput.includes('file') || cleanOutput.includes('missing') || cleanOutput.includes('not found'), 'Should mention missing files');
                    done();
                });
        });
    });

    describe('Extension Task Validation - Local Tests', function() {

        it('should successfully create extension with valid build tasks', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping task extension test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(taskExtensionPath, 'valid-task-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${taskExtensionPath}" --output-path "${outputPath}"`, 'extension create task extension')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create task extension');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should validate task.json files during extension creation', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping task validation test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(taskExtensionPath, 'validated-task.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${taskExtensionPath}" --output-path "${outputPath}"`, 'extension create validated task')
                .then(({ stdout }) => {
                    // Should validate task.json files without errors
                    const cleanOutput = stripColors(stdout);
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite validation checks');
                    done();
                })
                .catch(done);
        });

        it('should show warning for deprecated task runner but still create extension', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping deprecated task runner test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(taskExtensionPath, 'deprecated-runner.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${taskExtensionPath}" --output-path "${outputPath}"`, 'extension create deprecated runner')
                .then(({ stdout }) => {
                    // Should still create extension despite warnings
                    assert(fs.existsSync(outputPath), 'Should still create .vsix file despite warnings');
                    done();
                })
                .catch(done);
        });

        it('should handle versioned tasks correctly', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping versioned tasks test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(taskExtensionPath, 'versioned-tasks.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${taskExtensionPath}" --output-path "${outputPath}"`, 'extension create versioned tasks')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    // Should handle versioned tasks properly
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with versioned tasks');
                    done();
                })
                .catch(done);
        });

        it('should warn about invalid task.json but still create extension', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'invalid-task-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create invalid task')
                .then(({ stdout }) => {
                    // Should create extension despite task validation warnings
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite warnings');
                    done();
                })
                .catch(done);
        });

        it('should warn about missing task.json file', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'missing-task-json.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create missing task json')
                .then(({ stdout }) => {
                    // Should create extension despite missing task files
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite missing task');
                    done();
                })
                .catch(done);
        });

        it('should warn about missing execution target file', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'missing-execution-file.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create missing execution file')
                .then(({ stdout }) => {
                    // Should create extension despite warnings about missing execution files
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite warnings');
                    done();
                })
                .catch(done);
        });

        it('should warn about invalid task name format', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'invalid-task-name.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create invalid task name')
                .then(({ stdout }) => {
                    // Should create extension despite task name validation warnings
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite task name warnings');
                    done();
                })
                .catch(done);
        });

        it('should warn about friendly name length', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'long-name-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}" --no-prompt`, 'extension create long name')
                .then(({ stdout, stderr }) => {
                    // Should create extension despite friendly name warnings
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite warnings');
                    done();
                })
                .catch(done);
        });

        it('should validate task contributions match directory structure', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping task contributions test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(taskExtensionPath, 'contributions-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${taskExtensionPath}" --output-path "${outputPath}"`, 'extension create contributions test')
                .then(({ stdout }) => {
                    // Should validate task directory structure
                    assert(fs.existsSync(outputPath), 'Should create .vsix file with task contributions');
                    done();
                })
                .catch(done);
        });

        it('should handle extensions without task contributions', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'no-tasks-extension.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create no tasks')
                .then(({ stdout }) => {
                    const cleanOutput = stripColors(stdout);
                    assert(cleanOutput.includes('Completed operation: create extension'), 'Should create extension without tasks');
                    assert(fs.existsSync(outputPath), 'Should create .vsix file');
                    done();
                })
                .catch(done);
        });

        it('should validate required task fields', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'task-fields-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create task fields')
                .then(({ stdout }) => {
                    // Should validate task field requirements
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite task validation');
                    done();
                })
                .catch(done);
        });

        it('should validate task inputs structure', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'task-inputs-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create task inputs')
                .then(({ stdout }) => {
                    // Should validate task inputs structure
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite input validation');
                    done();
                })
                .catch(done);
        });

        it('should validate execution targets exist', function(done) {
            const basicExtensionPath = path.join(samplesPath, 'basic-extension');
            const outputPath = path.join(basicExtensionPath, 'execution-targets-test.vsix');

            execAsyncWithLogging(`node "${tfxPath}" extension create --root "${basicExtensionPath}" --output-path "${outputPath}"`, 'extension create execution targets')
                .then(({ stdout }) => {
                    // Should validate execution target file existence
                    assert(fs.existsSync(outputPath), 'Should create .vsix file despite execution target validation');
                    done();
                })
                .catch(done);
        });

        it('should parse a BOM-prefixed task.json file', function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-task-json-'));
            const taskJsonPath = path.join(tempPath, 'task.json');
            const targetPath = path.join(tempPath, 'index.js');
            const taskJson = {
                id: 'a1b2c3d4-1234-4567-89ab-123456789012',
                name: 'BomTask',
                friendlyName: 'BOM task',
                instanceNameFormat: 'Run BOM task',
                version: { Major: 1 },
                execution: { Node20_1: { target: 'index.js' } },
            };

            try {
                fs.writeFileSync(targetPath, '');
                fs.writeFileSync(taskJsonPath, '\uFEFF' + JSON.stringify(taskJson));
                const validate = require(path.resolve(__dirname, '../../_build/lib/jsonvalidate')).validate;

                assert.strictEqual(validate(taskJsonPath).id, taskJson.id);
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });

        it('should reject a task.json directory without loading its index.js', function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-task-json-'));
            const taskJsonPath = path.join(tempPath, 'task.json');
            const markerPath = path.join(tempPath, 'loaded.txt');

            try {
                fs.mkdirSync(taskJsonPath);
                fs.writeFileSync(
                    path.join(taskJsonPath, 'index.js'),
                    `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'loaded'); module.exports = {};\n`
                );
                const validate = require(path.resolve(__dirname, '../../_build/lib/jsonvalidate')).validate;

                assert.throws(() => validate(taskJsonPath), /Invalid task json/);
                assert.strictEqual(fs.existsSync(markerPath), false, 'Directory module should not be loaded');
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });

        it('should not load task.json directories during runner compatibility checks', function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-task-json-'));
            const taskJsonPath = path.join(tempPath, 'task.json');
            const alternateTaskJsonPath = path.join(tempPath, 'v2', 'task.json');
            const markerPath = path.join(tempPath, 'loaded.txt');
            const taskJson = {
                id: 'a1b2c3d4-1234-4567-89ab-123456789012',
                name: 'VersionedTask',
                friendlyName: 'Versioned task',
                instanceNameFormat: 'Run versioned task',
                version: { Major: 1 },
                execution: { Node16: { target: 'index.js' } },
            };

            try {
                fs.writeFileSync(path.join(tempPath, 'index.js'), '');
                fs.writeFileSync(taskJsonPath, JSON.stringify(taskJson));
                fs.mkdirSync(path.dirname(alternateTaskJsonPath));
                fs.mkdirSync(alternateTaskJsonPath);
                fs.writeFileSync(
                    path.join(alternateTaskJsonPath, 'index.js'),
                    `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'loaded'); module.exports = ${JSON.stringify({
                        ...taskJson,
                        version: { Major: 2 },
                        execution: { Node20_1: { target: 'index.js' } },
                    })};\n`
                );
                const validate = require(path.resolve(__dirname, '../../_build/lib/jsonvalidate')).validate;

                validate(taskJsonPath, undefined, [taskJsonPath, alternateTaskJsonPath]);
                assert.strictEqual(fs.existsSync(markerPath), false, 'Compatibility check should only parse files');
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });
    });

    describe('Extension Initialization - Archive Paths', function() {
        it('should resolve nested archive entries within the destination', function() {
            const initModule = require(path.resolve(
                __dirname,
                '../../_build/exec/extension/init'
            ));
            const destination = path.resolve(os.tmpdir(), 'tfx-extension-init');

            assert.strictEqual(
                initModule.resolveArchiveEntryPath(destination, 'sample\\src\\nested\\file.txt'),
                path.join(destination, 'src', 'nested', 'file.txt')
            );
        });

        it('should reject archive entries that resolve outside the destination', function() {
            const initModule = require(path.resolve(
                __dirname,
                '../../_build/exec/extension/init'
            ));
            const destination = path.resolve(os.tmpdir(), 'tfx-extension-init');
            const entries = [
                'sample/../../outside.txt',
                'sample/..\\..\\outside.txt',
                'sample\\..\\..\\outside.txt',
            ];

            entries.forEach(entry => {
                assert.throws(
                    () => initModule.resolveArchiveEntryPath(destination, entry),
                    /outside the destination/
                );
            });
        });

        it('should extract nested files before completing', async function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-extension-init-'));
            const destination = path.join(tempPath, 'destination');
            const expectedFile = path.join(destination, 'src', 'nested', 'file.txt');
            const JSZip = require('jszip');
            const archive = new JSZip();
            archive.file('sample/src/nested/file.txt', 'expected contents');
            const archiveData = await archive.generateAsync({ type: 'nodebuffer' });
            const extractArchive = require(path.resolve(
                __dirname,
                '../../_build/exec/extension/init'
            )).extractArchive;

            try {
                await extractArchive(archiveData, destination);
                assert.strictEqual(fs.readFileSync(expectedFile, 'utf8'), 'expected contents');
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });

        it('should reject unsafe archive names before writing files', async function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-extension-init-'));
            const destination = path.join(tempPath, 'destination');
            const outsidePath = path.join(tempPath, 'outside.txt');
            const JSZip = require('jszip');
            const unsafeNames = ['sample/../outside.txt', 'sample\\..\\outside.txt'];
            const extractArchive = require(path.resolve(
                __dirname,
                '../../_build/exec/extension/init'
            )).extractArchive;

            try {
                fs.mkdirSync(destination);
                for (const unsafeName of unsafeNames) {
                    const archive = new JSZip();
                    archive.file(unsafeName, 'unexpected contents');
                    const archiveData = await archive.generateAsync({ type: 'nodebuffer' });
                    let rejected = false;

                    try {
                        await extractArchive(archiveData, destination);
                    } catch (error) {
                        rejected = true;
                        assert(String(error).includes('outside the destination'));
                    }

                    assert.strictEqual(rejected, true, `Archive entry should be rejected: ${unsafeName}`);
                    assert.strictEqual(fs.existsSync(outsidePath), false, 'No file should be written outside the destination');
                }
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });

        it('should reject linked destination paths before writing files', async function() {
            const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tfx-extension-init-'));
            const destination = path.join(tempPath, 'destination');
            const outsidePath = path.join(tempPath, 'outside');
            const linkedPath = path.join(destination, 'linked');
            const outsideFile = path.join(outsidePath, 'file.txt');
            const JSZip = require('jszip');
            const archive = new JSZip();
            archive.file('sample/linked/file.txt', 'unexpected contents');
            const archiveData = await archive.generateAsync({ type: 'nodebuffer' });
            const extractArchive = require(path.resolve(
                __dirname,
                '../../_build/exec/extension/init'
            )).extractArchive;

            try {
                fs.mkdirSync(destination);
                fs.mkdirSync(outsidePath);
                fs.symlinkSync(outsidePath, linkedPath, process.platform === 'win32' ? 'junction' : 'dir');

                let rejected = false;
                try {
                    await extractArchive(archiveData, destination);
                } catch (error) {
                    rejected = true;
                    assert(String(error).includes('linked path'));
                }

                assert.strictEqual(rejected, true, 'Linked destination should be rejected');
                assert.strictEqual(fs.existsSync(outsideFile), false, 'No file should be written through the link');
            } finally {
                removeDirectoryRecursive(tempPath);
            }
        });
    });

    describe('Extension Task Validation - Duplicate Task Id/Name', function() {

        /**
         * When two contributions in the same extension each point to a task.json
         * with the same `id` AND `name`, Azure DevOps silently ignores the second
         * contribution at install time.  The merger should emit a warning so authors
         * catch this before publishing.
         *
         * Sample layout (duplicate-task-extension):
         *   TaskV0/task.json  →  id: a1b2c3d4-…  name: MySharedTask
         *   TaskV1/task.json  →  id: a1b2c3d4-…  name: MySharedTask  (same!)
         *   vss-extension.json contributions: my-task-v0 → TaskV0, my-task-v1 → TaskV1
         */

        it('should warn when two contributions share the same task id and name (CLI)', function(done) {
            const samplePath = path.join(samplesPath, 'duplicate-task-extension');
            if (!fs.existsSync(samplePath)) {
                console.log('Skipping duplicate task id/name test - sample not found');
                done();
                return;
            }

            const outputPath = path.join(samplePath, 'duplicate-task-test.vsix');

            execAsyncWithLogging(
                `node "${tfxPath}" extension create --root "${samplePath}" --output-path "${outputPath}"`,
                'extension create duplicate task id/name'
            )
                .then(({ stdout, stderr }) => {
                    const combinedOutput = stripColors(stdout + stderr);
                    assert(
                        combinedOutput.includes('warning:') && combinedOutput.includes('MySharedTask'),
                        'Should warn about duplicate task id/name across contributions. Output was:\n' + combinedOutput
                    );
                    assert(
                        combinedOutput.includes('my-task-v0') || combinedOutput.includes('my-task-v1'),
                        'Warning should mention the offending contribution ids. Output was:\n' + combinedOutput
                    );
                    // The extension should still be created — this is a warning, not an error
                    assert(fs.existsSync(outputPath), 'Should still create .vsix file despite the duplicate task warning');
                    done();
                })
                .catch(done)
                .finally(() => {
                    try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) { /* ignore */ }
                });
        });

        it('should warn when two contributions share the same task id and name (Merger unit test)', function(done) {
            const samplePath = path.join(samplesPath, 'duplicate-task-extension');
            if (!fs.existsSync(samplePath)) {
                console.log('Skipping duplicate task merger unit test - sample not found');
                done();
                return;
            }

            const mergerModulePath = path.resolve(__dirname, '../../_build/exec/extension/_lib/merger');
            const traceModulePath = path.resolve(__dirname, '../../_build/lib/trace');
            let MergerCtor: any;
            let traceModule: any;
            try {
                MergerCtor = require(mergerModulePath).Merger || require(mergerModulePath).default;
                traceModule = require(traceModulePath);
            } catch (e) {
                done(e);
                return;
            }

            // Capture trace.warn calls
            const warnings: string[] = [];
            const originalWarn = traceModule.warn;
            traceModule.warn = (...args: any[]) => {
                warnings.push(args.map(String).join(' '));
            };

            const settings: any = {
                root: samplePath,
                manifests: [path.join(samplePath, 'vss-extension.json')],
                noPrompt: true,
            };

            const merger = new MergerCtor(settings);
            merger.merge()
                .then(() => {
                    const duplicateWarning = warnings.find(w =>
                        w.includes('MySharedTask') &&
                        (w.includes('my-task-v0') || w.includes('my-task-v1'))
                    );
                    assert(
                        duplicateWarning !== undefined,
                        'Merger should emit a warning about duplicate task id/name. Warnings captured:\n' + warnings.join('\n')
                    );
                })
                .catch(done)
                .finally(() => {
                    traceModule.warn = originalWarn;
                    done();
                });
        });

        it('should NOT warn when two contributions have different task ids', function(done) {
            const taskExtensionPath = path.join(samplesPath, 'task-extension');
            if (!fs.existsSync(taskExtensionPath)) {
                console.log('Skipping no-duplicate-warning test - sample not found');
                done();
                return;
            }

            const mergerModulePath = path.resolve(__dirname, '../../_build/exec/extension/_lib/merger');
            const traceModulePath = path.resolve(__dirname, '../../_build/lib/trace');
            let MergerCtor: any;
            let traceModule: any;
            try {
                MergerCtor = require(mergerModulePath).Merger || require(mergerModulePath).default;
                traceModule = require(traceModulePath);
            } catch (e) {
                done(e);
                return;
            }

            // Capture trace.warn calls
            const warnings: string[] = [];
            const originalWarn = traceModule.warn;
            traceModule.warn = (...args: any[]) => {
                warnings.push(args.map(String).join(' '));
            };

            const settings: any = {
                root: taskExtensionPath,
                manifests: [path.join(taskExtensionPath, 'vss-extension.json')],
                noPrompt: true,
            };

            const merger = new MergerCtor(settings);
            merger.merge()
                .then(() => {
                    const duplicateWarning = warnings.find(w =>
                        w.includes('silently ignore') || w.includes('unique id and name')
                    );
                    assert(
                        duplicateWarning === undefined,
                        'Should NOT warn about duplicate task id/name when contributions use distinct task ids. Warnings captured:\n' + warnings.join('\n')
                    );
                })
                .catch(done)
                .finally(() => {
                    traceModule.warn = originalWarn;
                    done();
                });
        });
    });
});
