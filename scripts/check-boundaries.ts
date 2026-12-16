import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Resolve aliases using the same TypeScript configuration as each interface.
const require = createRequire(new URL('../modules/ui/package.json', import.meta.url));
const ts: typeof import('../modules/ui/node_modules/typescript') = require('typescript');
const root = path.resolve(import.meta.dir, '..');
const packages = ['crypto', 'p2p', 'sync', 'ui', 'vault', 'ui-kit', 'db', 'diagnostics', 'extension-contract', 'extension-sdk', 'client-extension'] as const;
type Package = typeof packages[number];
const allowed: Record<Package, readonly Package[]> = {
    crypto: ['crypto'],
    p2p: ['p2p', 'crypto'],
    sync: ['sync', 'p2p', 'crypto'],
    ui: ['ui', 'crypto', 'p2p', 'sync', 'vault', 'ui-kit', 'db', 'extension-contract'],
    vault: ['vault', 'db', 'crypto'],
    'ui-kit': ['ui-kit'],
    db: ['db'],
    diagnostics: ['diagnostics'],
    'extension-contract': ['extension-contract'],
    'extension-sdk': ['extension-sdk', 'extension-contract'],
    'client-extension': ['client-extension', 'ui-kit', 'diagnostics', 'extension-contract']
};

function owner(file: string): Package | undefined {
    return packages.find((name) => {
        const directory = path.join(root, 'modules', name);
        return file === directory || file.startsWith(directory + path.sep);
    });
}

function files(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) return files(file);
        return /\.(?:ts|tsx|js)$/.test(entry.name) ? [file] : [];
    });
}

const internalAliases = new Set([
    'app', 'boot', 'collections', 'comp', 'const', 'extension-contract', 'framework', 'hbs-helpers',
    'hooks', 'locales', 'models', 'presenters', 'storage', 'templates', 'ui-kit',
    'util', 'vault', 'views'
]);

function literal(node: import('../modules/ui/node_modules/typescript').Node): string | undefined {
    return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
}

function unresolvedTargetFile(specifier: string, file: string): string | undefined {
    if (specifier.startsWith('.')) return path.resolve(path.dirname(file), specifier);
    if (specifier.startsWith('@keewebx/')) return path.resolve(root, 'modules', specifier.slice('@keewebx/'.length));
    const candidate = specifier.startsWith('ui-kit/')
        ? path.resolve(root, 'modules/ui-kit/src', specifier.slice('ui-kit/'.length))
        : undefined;
    return candidate && existsSync(candidate) ? realpathSync(candidate) : undefined;
}

const connectDirectories = ['ui', 'vault'].map((name) =>
    path.join(root, 'modules', name, 'src', 'extensions', 'core', 'connect') + path.sep
);

function importsConnectImplementation(file: string, targetFile: string): boolean {
    return connectDirectories.some((directory) =>
        targetFile.startsWith(directory) && targetFile !== path.join(directory, 'index.ts') &&
        !file.startsWith(directory)
    );
}

const syncDirectory = path.join(root, 'modules/ui/src/extensions/core/device-sync') + path.sep;
const browserTransport = path.join(root, 'modules/p2p/src/browser') + path.sep;
const syncRegistration = path.join(root, 'modules/ui/src/extensions/vault-sync.ts');

let errors = 0;
let checked = 0;
for (const name of packages) {
    const directory = path.join(root, 'modules', name);
    checkSource(name, directory);
    if (name === 'client-extension') checkSource(name, path.join(directory, 'userscript'));
}

function checkSource(name: Package, directory: string) {
    const source = path.join(directory, name === 'db' ? 'lib' : 'src');
    let options: import('../modules/ui/node_modules/typescript').CompilerOptions = {};
    if (name !== 'ui-kit' && name !== 'diagnostics') {
        const configPath = path.join(directory, 'tsconfig.json');
        const config = ts.readConfigFile(configPath, ts.sys.readFile);
        if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
        options = ts.parseJsonConfigFileContent(config.config, ts.sys, directory, undefined, configPath).options;
    }
    for (const file of files(source)) {
        const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        function visit(node: import('../modules/ui/node_modules/typescript').Node) {
            let specifier: string | undefined;
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                specifier = node.moduleSpecifier.text;
            } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
                node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
                specifier = node.moduleReference.expression.text;
            } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
                specifier = node.argument.literal.text;
            } else if (ts.isCallExpression(node) && node.arguments.length &&
                (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                    (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
                specifier = literal(node.arguments[0]);
            }
            if (specifier) {
                checked++;
                const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
                const targetFile = resolved ? realpathSync(resolved.resolvedFileName) : unresolvedTargetFile(specifier, file);
                const target = targetFile ? owner(targetFile) : specifier === 'kdbxweb' ? 'db' : undefined;
                const unresolvedInternal = !resolved && !target &&
                    (internalAliases.has(specifier.split('/')[0]) || specifier.startsWith('@keewebx/'));
                let error: string | undefined;
                if (unresolvedInternal) error = 'Unresolved internal import';
                else if (target && !allowed[name].includes(target)) error = `${name} must not import ${target}`;
                else if (targetFile && importsConnectImplementation(file, targetFile)) {
                    error = 'Import Connect through its public index.ts';
                } else if (targetFile?.startsWith(browserTransport) && !file.startsWith(browserTransport) &&
                    !file.startsWith(syncDirectory)) {
                    error = 'Only browser adapters may use the WebRTC implementation';
                } else if (targetFile?.startsWith(syncDirectory) && !file.startsWith(syncDirectory) &&
                    !(file === syncRegistration && targetFile === path.join(syncDirectory, 'index.ts'))) {
                    error = 'Access Device Sync through its registered contribution';
                } else if (name === 'ui' && (target === 'sync' || target === 'p2p') && !file.startsWith(syncDirectory)) {
                    error = 'Use the registered sync interface outside Device Sync';
                }
                if (error) {
                    const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1;
                    console.error(`${path.relative(root, file)}:${line}: ${error} (${specifier})`);
                    errors++;
                }
            }
            ts.forEachChild(node, visit);
        }
        visit(ast);
    }
}

if (errors) process.exit(1);
console.log(`Package boundaries passed (${checked} imports checked).`);
