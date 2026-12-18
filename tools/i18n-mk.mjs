/* 把 { key: { lang: '文案' } } 摊成 dict-set.mjs 要的 { key: [51 段] }。
 *
 * 为什么不直接写位置数组：51 段手写位置，漏一门 / 错一位都是看不出来的
 * （错了就是"某个语言里出现了别的语言的句子"，只有那门语言的用户能发现）。
 * 用语言代码当键，缺哪门当场报错。
 */
import fs from 'node:fs';
import path from 'node:path';

const LANGS = [
  'en', 'ar', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'es',
  'es-419', 'et', 'fa', 'fi', 'fil', 'fr', 'gu', 'he', 'hi', 'hr',
  'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'lv', 'ml', 'mr',
  'ms', 'nb', 'nl', 'pl', 'pt-BR', 'pt-PT', 'ro', 'ru', 'sk', 'sl',
  'sr', 'sv', 'sw', 'ta', 'te', 'th', 'tr', 'uk', 'vi', 'zh-CN', 'zh-TW',
];

export function expand(table) {
  const out = {};
  const problems = [];
  for (const [key, byLang] of Object.entries(table)) {
    const extra = Object.keys(byLang).filter((k) => !LANGS.includes(k));
    if (extra.length) problems.push(`${key}: 不认识的语言代码 ${extra.join(', ')}`);
    const missing = LANGS.filter((k) => !byLang[k] || !String(byLang[k]).trim());
    if (missing.length) problems.push(`${key}: 缺 ${missing.join(', ')}`);
    const segs = LANGS.map((k) => String(byLang[k] == null ? '' : byLang[k]));
    segs.forEach((s, i) => {
      if (s.includes('|')) problems.push(`${key}[${LANGS[i]}]: 含 | 分隔符`);
    });
    /* 占位符必须一门不差 —— 少一个 {name}，那句就永远是"语言："后面空着 */
    const ph = (s) => (String(s).match(/\{(\w+)\}/g) || []).sort().join(',');
    const base = ph(segs[0]);
    LANGS.forEach((k, i) => {
      if (ph(segs[i]) !== base) {
        problems.push(`${key}[${k}]: 占位符 ${ph(segs[i]) || '（无）'} ≠ 英文 ${base || '（无）'}`);
      }
    });
    out[key] = segs;
  }
  if (problems.length) {
    console.error('✗ 校验失败：\n  ' + problems.join('\n  '));
    process.exit(1);
  }
  return out;
}

/* 直接跑：node tools/i18n-mk.mjs <输入.mjs> <输出.json>
 * 输入文件默认导出 { key: { lang: 文案 } }。 */
if (import.meta.filename === process.argv[1]) {
  const [, , input, output] = process.argv;
  if (!input || !output) {
    console.error('用法：node tools/i18n-mk.mjs <输入.mjs> <输出.json>');
    process.exit(2);
  }
  const mod = await import('file://' + path.resolve(input) + `?t=${Date.now()}`);
  const table = mod.default || mod.TABLE;
  const expanded = expand(table);
  fs.writeFileSync(output, JSON.stringify(expanded));
  console.log(`✓ 摊开 ${Object.keys(expanded).length} 条 → ${output}`);
}
