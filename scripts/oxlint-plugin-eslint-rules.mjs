import { builtinRules } from 'eslint/use-at-your-own-risk';

/**
 * Oxlint does not implement ESLint's `camelcase` rule natively.
 * Re-export it through Oxlint's JS plugin bridge so naming parity is exact.
 *
 * @type {import('eslint').ESLint.Plugin}
 */
const plugin = {
	meta: {
		name: 'eslint-rules'
	},
	rules: {
		camelcase: builtinRules.get('camelcase')
	}
};

export default plugin;
