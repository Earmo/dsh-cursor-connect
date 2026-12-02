/** 共用的损坏保管库样本，带有用于检查对外输出的假内容标记。 */
export const VAULT_FIXTURE_DETAIL = 'vault-fixture-private'

export const INVALID_VAULT_CASES = [
  { shape: '数字', fields: { apiKey: 42 } },
  { shape: '对象', fields: { apiKey: { value: VAULT_FIXTURE_DETAIL } } },
  { shape: '空值', fields: { apiKey: null } },
  { shape: '缺失', fields: {} },
].map(({ shape, fields }) => ({
  shape,
  contents: JSON.stringify({ version: 1, ...fields, detail: VAULT_FIXTURE_DETAIL }),
}))
