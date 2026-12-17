// @ts-check

const js = require('@eslint/js');
const globals = require('globals');
const tseslint = require('typescript-eslint');
const pluginImport = require('eslint-plugin-import');
const pluginNode = require('eslint-plugin-n');
const prettierRecommended = require('eslint-plugin-prettier/recommended');

/** @type {import('eslint').Linter.Config[]} */
const config = [
    { ignores: ['**/test-support', '**/eslint.config.cjs'] },
    js.configs.recommended,
    prettierRecommended,
    { rules: { 'no-unused-expressions': 'error' } },
    {
        files: ['**/*.{ts,tsx}'],
        plugins: {
            'import': pluginImport,
            'n': pluginNode,
            '@typescript-eslint': tseslint.plugin
        },

        linterOptions: {
            reportUnusedDisableDirectives: false
        },

        languageOptions: {
            parser: tseslint.parser,
            ecmaVersion: 13,
            parserOptions: {
                project: [
                    'tsconfig.json',
                    'jsconfig.json',
                ],
                tsconfigRootDir: __dirname,
            },
            globals: {
                guid: 'readonly',
                uuid: 'readonly',
                ...globals.browser,
                ...globals.node,
                ...globals.jest,
                ...globals.jquery,
                ...globals.mocha,
                _: true,
                $: true
            },
            sourceType: 'module',
        },
        rules: {

            /*
                Turn off original and add back typescript version
            */

            "no-unused-vars": 'off',
            "@typescript-eslint/no-unused-vars": ["error"],

            "no-redeclare": 'off',
            "@typescript-eslint/no-redeclare": "error",

            'array-callback-return': 'error',
            'curly': 'error',
            'eqeqeq': 'error',
            'no-alert': 'error',
            'no-array-constructor': 'error',
            'no-console': 'off',
            'no-debugger': 'error',
            'no-dupe-class-members': 'error',
            'no-duplicate-imports': 'error',
            'no-empty': 'off',
            'no-eval': 'error',
            'no-mixed-operators': 'off',
            'no-new-func': 'error',
            'no-new-object': 'error',
            'no-throw-literal': 'off',
            'no-unneeded-ternary': 'error',
            'no-unused-expressions': 'off',
            '@typescript-eslint/no-unused-expressions': 'error',
            'no-useless-constructor': 'error',
            'no-useless-escape': 'off',
            'no-var': 'error',
            'object-curly-spacing': 'off',
            'object-property-newline': 'off',
            'object-shorthand': 'error',
            'one-var': 'off',
            'prefer-arrow-callback': 'error',
            'prefer-const': 'error',
            'prefer-promise-reject-errors': 'off',
            'prefer-rest-params': 'error',
            'prefer-spread': 'error',
            'quote-props': 'off',
            'semi': ['error', 'always'],
            'space-before-function-paren': 'off',
            'strict': ['error', 'never'],
            'camelcase': [
                'error',
                {
                    'properties': 'always'
                }
            ],
            'no-restricted-syntax': [
                'error',
                {
                    'selector': 'ExportDefaultDeclaration',
                    'message': 'Prefer named exports'
                }
            ],

            /*
                @plugin         eslint-plugin-import
            */

            'import/no-webpack-loader-syntax': 'off',
            'import/no-relative-parent-imports': 'off',
            'import/first': 'error',
            'import/no-default-export': 'error',

            /*
                @plugin         eslint-plugin-n
                @url            https://github.com/eslint-community/eslint-plugin-n
            */

            'n/no-callback-literal': 0,
            'n/no-deprecated-api': 'error',
            'n/no-exports-assign': 'error',
            'n/no-extraneous-import': 'error',
            'n/no-extraneous-require': [
                'error',
                {
                    'allowModules': ['electron', 'electron-notarize'],
                    'resolvePaths': [],
                    'tryExtensions': []
                }
            ],
            'n/no-hide-core-modules': 'off',
            'n/no-missing-import': 'off',
            'n/no-missing-require': 'off',
            'n/no-mixed-requires': 'error',
            'n/no-new-require': 'error',
            'n/no-path-concat': 'error',
            'n/no-process-env': 'off',
            'n/no-process-exit': 'off',
            'n/no-restricted-import': 'error',
            'n/no-restricted-require': 'error',
            'n/no-sync': 'off',
            'n/no-unpublished-bin': 'error',
            'n/no-unpublished-import': 'error',
            'n/no-unpublished-require': 'error',
            'n/no-unsupported-features/es-builtins': 'error',
            'n/no-unsupported-features/es-syntax': 'error',
            'n/no-unsupported-features/node-builtins': 'off',
            'n/prefer-global/buffer': 'error',
            'n/prefer-global/console': 'error',
            'n/prefer-global/process': 'error',
            'n/prefer-global/text-decoder': 'error',
            'n/prefer-global/text-encoder': 'error',
            'n/prefer-global/url': 'error',
            'n/prefer-global/url-search-params': 'error',
            'n/prefer-node-protocol': 'off',
            'n/prefer-promises/dns': 'off',
            'n/prefer-promises/fs': 'off',
            'n/process-exit-as-throw': 'error',

            /*
                @plugin         eslint-plugin-prettier

                prettier parser options:
                    - https://prettier.io/docs/en/options.html
            */

            'prettier/prettier': [
                'error',
                {
                    experimentalTernaries: false,
                    printWidth: 100,
                    tabWidth: 4,
                    useTabs: false,
                    semi: true,
                    singleQuote: true,
                    quoteProps: 'preserve',
                    jsxSingleQuote: true,
                    trailingComma: 'none',
                    bracketSpacing: true,
                    bracketSameLine: false,
                    arrowParens: 'always',
                    proseWrap: 'preserve',
                    htmlWhitespaceSensitivity: 'ignore',
                    endOfLine: 'auto',
                    parser: 'typescript',
                    embeddedLanguageFormatting: 'auto',
                    singleAttributePerLine: true
                }
            ]
        }
    },
    {
        files: ['test/**/*.ts'],
        languageOptions: {
            ecmaVersion: 11,
            parserOptions: {
                project: [
                    'tsconfig.json'
                ]
            },
        },
        rules: {
            '@typescript-eslint/no-unsafe-call': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/ban-ts-comment': 'off',
            '@typescript-eslint/no-non-null-assertion': 'off',
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
            '@typescript-eslint/no-var-requires': 'off',
            '@typescript-eslint/no-explicit-any': 'off'
        }
    }
];

module.exports = config;
