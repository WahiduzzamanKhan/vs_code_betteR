import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export default tseslint.config(
    { ignores: ['out/**', 'node_modules/**', 'lint/**', 'test-fixtures/**', 'scripts/**'] },
    {
        files: ['src/**/*.ts'],
        extends: [tseslint.configs.recommendedTypeChecked],
        languageOptions: {
            parserOptions: {
                // The root tsconfig.json, which the extension's own build reads.
                projectService: true,
                tsconfigRootDir: root,
            },
        },
        rules: {
            // ark's replies are untyped JSON, so values read from them are `any` by
            // design. Typing every reply is a separate refactor.
            '@typescript-eslint/no-unsafe-argument': 'off',
            '@typescript-eslint/no-unsafe-assignment': 'off',
            '@typescript-eslint/no-unsafe-call': 'off',
            '@typescript-eslint/no-unsafe-member-access': 'off',
            '@typescript-eslint/no-unsafe-return': 'off',
            // Handlers that must return a Promise are async by contract, even when
            // they have nothing to await.
            '@typescript-eslint/require-await': 'off',
        },
    },
);
