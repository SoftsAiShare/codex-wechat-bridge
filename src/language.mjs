// Store this preference independently so changing languages never races a CLI or workspace update.
export async function languageOf(store) {
  return await store?.load('language.json', null) === 'en' ? 'en' : 'zh-CN';
}
export const translate = language => (zh, en) => language === 'en' ? en : zh;
