import crypto from 'crypto';
import { pathToFileURL } from 'url';
import admin from 'firebase-admin';
import Parser from 'rss-parser';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const parser = new Parser({ timeout: 15000 });

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT;

const NOTICIAS_COLLECTION = 'radar_noticias_usadas';
const TELEGRAM_LIMIT = 4000; // limite do Telegram é 4096; deixa margem

// Somente estes sites são aceitos (o domínio de cada notícia é conferido no código).
// Para incluir/remover uma fonte, edite apenas esta lista.
export const TRUSTED_DOMAINS = [
  // Oficiais: governo, regulador e entidade do setor
  'ademicon.com.br', 'bcb.gov.br', 'gov.br', 'in.gov.br', 'abac.com.br',
  // Imprensa econômica/geral de referência
  'valor.globo.com', 'g1.globo.com', 'infomoney.com.br', 'exame.com', 'folha.uol.com.br',
  'estadao.com.br', 'cnnbrasil.com.br', 'istoedinheiro.com.br', 'agenciabrasil.ebc.com.br',
  'einvestidor.estadao.com.br', 'moneytimes.com.br', 'investnews.com.br', 'oglobo.globo.com'
];

// Interessa o consórcio como produto financeiro de compra de bens (vendido por administradoras como Ademicon, Porto etc.).
// Barra os outros "consórcios": prefeituras, municípios, empresas/construtoras, obras, licitações, energia etc.
const FORA_DO_ASSUNTO = /cons[óo]rcios? (p[úu]blicos?|intermunicipais?|de munic[íi]pios|municipais?|de sa[úu]de|de obras?|construtor\w*|de empresas|empresariais|de energia|de hidrel[ée]tric\w*|de [áa]gua|de saneamento|de transporte|de [ôo]nibus|de seguran[çc]a|de desenvolvimento|de infraestrutura|de pesquisa|de bancos)|cons[óo]rcios? (vence\w*|vencedor\w*|formado\w*|liderado\w*|re[úu]ne\w*)|licita[çc][ãa]o|concess[ãa]o|parceria p[úu]blico|\bsus\b|prefeitur\w*|governo (estadual|municipal)|C[âa]mara Municipal/i;

// Cada tópico vira uma busca própria; `match` é um filtro grosso, o Gemini faz o julgamento final.
export const TOPICS = [
  {
    key: 'consorcio', label: '📊 CONSÓRCIO', max: 5, pool: 15,
    query: 'consórcio (administradora OR contemplação OR "carta de crédito" OR cota OR ABAC OR "Banco Central" OR imóveis OR veículos OR Porto OR Ademicon OR Embracon OR Rodobens OR Itaú OR Bradesco OR Santander OR "Banco do Brasil") when:3d',
    match: (t) => /cons[óo]rcio/i.test(t) && !FORA_DO_ASSUNTO.test(t)
  },
  { key: 'ademicon', label: '🏢 ADEMICON', query: 'ademicon when:7d', match: (t) => /ademicon/i.test(t), max: 3, pool: 8 }
];

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export const feedUrl = (query) => {
  const sites = TRUSTED_DOMAINS.map(d => `site:${d}`).join(' OR ');
  return `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} (${sites})`)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`;
};

function checkEnv() {
  const missing = Object.entries({ GEMINI_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, FIREBASE_SERVICE_ACCOUNT })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    throw new Error(`Secrets não configurados no GitHub: ${missing.join(', ')}`);
  }
}

let db;
function getDb() {
  if (!db) {
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
    }
    db = admin.firestore();
  }
  return db;
}

// Título sem o " - Veículo" final, sem acentos/pontuação: a mesma notícia em sites diferentes gera o mesmo id.
export function normalizeTitle(title = '') {
  return title
    .replace(/\s[-–|]\s[^-–|]{2,40}$/, '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function generateDocId(title) {
  return crypto.createHash('md5').update(normalizeTitle(title)).digest('hex');
}

// O rss-parser descarta o atributo url de <source>; lemos do XML bruto, na mesma ordem dos itens.
export function extractSourceUrls(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(m => (m[1].match(/<source[^>]*\surl="([^"]+)"/) || [])[1] || '');
}

export function isTrusted(sourceUrl) {
  let host;
  try { host = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { return false; }
  // gov.br e in.gov.br só valem no portal federal; subdomínios de estados/prefeituras (sp.gov.br etc.) não.
  if (host === 'gov.br' || host.endsWith('.gov.br')) {
    return host === 'gov.br' || host === 'in.gov.br' || host === 'bcb.gov.br' || host.endsWith('.bcb.gov.br');
  }
  return TRUSTED_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
}

async function fetchFeed(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'pt-BR,pt;q=0.9' },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`HTTP Status ${response.status}`);
      const xml = await response.text();
      const feed = await parser.parseString(xml);
      const sources = extractSourceUrls(xml);
      feed.items.forEach((item, i) => { item.sourceUrl = sources[i] || ''; });
      return feed;
    } catch (err) {
      console.warn(`Aviso na tentativa ${attempt}/2: ${err.message}`);
      if (attempt < 2) await sleep(3000);
    }
  }
  return null;
}

// Mantém só notícias de fonte confiável que falam do tópico, sem duplicatas, da mais recente à mais antiga.
export function toCandidates(items, topic) {
  const seen = new Set();
  return items
    .filter(item => item.title && item.link && isTrusted(item.sourceUrl) && topic.match(item.title))
    .map(item => ({
      id: generateDocId(item.title),
      title: item.title.replace(/\s[-–|]\s[^-–|]{2,40}$/, '').trim(),
      outlet: item.source || (item.sourceUrl ? new URL(item.sourceUrl).hostname.replace(/^www\./, '') : ''),
      link: item.link,
      pubDate: item.pubDate
    }))
    .sort((a, b) => (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0))
    .filter(c => (seen.has(c.id) ? false : seen.add(c.id)));
}

async function pickUnused(candidates, pool) {
  if (!candidates.length) return [];
  const refs = candidates.map(c => getDb().collection(NOTICIAS_COLLECTION).doc(c.id));
  const snaps = await getDb().getAll(...refs); // uma leitura em lote
  return candidates.filter((c, i) => !snaps[i].exists).slice(0, pool);
}

const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];

const escapeHtml = (t = '') => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Pede ao Gemini para descartar o que não é de consórcio de imóveis/veículos, juntar repetidas e resumir em 1 frase.
// Só recebe títulos (o feed não traz o texto), então é instruído a não acrescentar nada além deles.
export async function summarize(sections, { models = GEMINI_MODELS, waitMs = 5000 } = {}) {
  const items = sections.flatMap(({ topic, articles }) =>
    articles.map(a => ({ id: a.id, assunto: topic.key, titulo: a.title, veiculo: a.outlet })));
  if (!items.length) return new Map();

  const prompt = `Você edita um resumo diário de notícias sobre CONSÓRCIO como produto financeiro de aquisição de bens (imóveis, veículos, serviços etc.), vendido por administradoras como Ademicon, Porto, Embracon, Rodobens e bancos, incluindo mercado, regras do Banco Central/ABAC, números do setor, lançamentos e dicas ao consumidor; e sobre a própria Ademicon. Notícias de outras empresas do setor também servem.

Notícias (só os títulos estão disponíveis):
${JSON.stringify(items)}

Para cada notícia relevante, escreva um resumo de UMA frase curta em português, usando SOMENTE o que está no título. Não invente números, causas nem detalhes.
Descarte (não inclua) notícias que não tratem desse consórcio de consumo nem da Ademicon, como consórcio de prefeituras ou municípios, consórcio público, entre empresas ou construtoras, de obras, licitações, energia, saúde, ou a palavra consórcio usada para outro fim e repetições do mesmo fato (mantenha uma só).
Responda APENAS JSON: {"itens":[{"id":"<id exato>","resumo":"..."}]}`;

  let lastError;
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
          }),
          signal: AbortSignal.timeout(60000)
        });
        if (!response.ok) {
          lastError = new Error(`${model} respondeu ${response.status}`);
          if (response.status !== 429 && response.status < 500) break; // 400/403/404: próximo modelo
          if (attempt < 2) await sleep(waitMs);
          continue;
        }
        const data = await response.json();
        const raw = (data.candidates?.[0]?.content?.parts?.[0]?.text || '')
          .replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : parsed.itens;
        if (!Array.isArray(list)) throw new Error('JSON sem "itens"');
        const known = new Set(items.map(i => i.id));
        return new Map(list.filter(i => known.has(i.id) && i.resumo).map(i => [i.id, String(i.resumo).trim()]));
      } catch (err) {
        lastError = err;
        if (attempt < 2) await sleep(waitMs);
      }
    }
  }
  console.warn(`Gemini indisponível (${lastError?.message}); enviando só os títulos filtrados.`);
  return null;
}

// summaries: Map id -> resumo (null = Gemini falhou: usa o título). Link embutido no nome do veículo.
export function buildMessage(sections, summaries = null, date = new Date()) {
  const day = date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const parts = [`🗞️ <b>Radar Consórcio</b> — ${day}`];
  for (const { topic, articles } of sections) {
    const shown = articles.filter(a => !summaries || summaries.has(a.id)).slice(0, topic.max);
    if (!shown.length) continue;
    parts.push(`\n<b>${topic.label}</b>`);
    for (const a of shown) {
      const text = escapeHtml(summaries?.get(a.id) || a.title);
      const outlet = escapeHtml(a.outlet || 'Leia');
      parts.push(`\n• ${text} (<a href="${escapeHtml(a.link)}">${outlet}</a>)`);
    }
  }
  return parts.length > 1 ? parts.join('\n') : '';
}

// Divide o texto em partes de até `limit` caracteres, quebrando em linhas e sem cortar emojis.
export function splitMessage(text, limit = TELEGRAM_LIMIT) {
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= limit) { current = candidate; continue; }
    if (current) chunks.push(current);
    // Linha sozinha maior que o limite: corta por caracteres (Array.from preserva emojis)
    const chars = Array.from(line);
    current = '';
    while (chars.length) {
      let piece = '';
      while (chars.length && (piece + chars[0]).length <= limit) piece += chars.shift();
      if (chars.length) chunks.push(piece); else current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function sendTelegramMessage(text) {
  if (!text) throw new Error('A mensagem veio vazia.');

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  for (const chunk of splitMessage(text)) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: chunk, parse_mode: 'HTML', disable_web_page_preview: true })
    });
    const data = await response.json();
    if (!data.ok) {
      const hint = /chat not found/i.test(data.description || '')
        ? ' Confira o secret TELEGRAM_CHAT_ID e se você já clicou em "Começar" no bot.'
        : '';
      throw new Error(`Erro na API do Telegram (${data.error_code}): ${data.description}.${hint}`);
    }
  }
}

async function markAsUsed(articles) {
  const batch = getDb().batch();
  for (const a of articles) {
    batch.set(getDb().collection(NOTICIAS_COLLECTION).doc(a.id), {
      title: a.title,
      link: a.link,
      usedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }
  await batch.commit();
}

async function run() {
  try {
    checkEnv();

    const sections = [];
    let anyFeedOk = false;
    for (const topic of TOPICS) {
      console.log(`Buscando: ${topic.key}...`);
      const feed = await fetchFeed(feedUrl(topic.query));
      if (!feed) { sections.push({ topic, articles: [] }); continue; }
      anyFeedOk = true;
      const articles = await pickUnused(toCandidates(feed.items || [], topic), topic.pool);
      console.log(`${topic.key}: ${articles.length} notícia(s) inédita(s) de fontes confiáveis.`);
      sections.push({ topic, articles });
    }
    if (!anyFeedOk) throw new Error('Todas as buscas de notícias falharam.');

    const all = sections.flatMap(s => s.articles);
    if (!all.length) {
      console.log('Nenhuma notícia inédita hoje.');
      process.exit(0);
    }

    const summaries = await summarize(sections);
    if (summaries) {
      for (const a of all.filter(x => !summaries.has(x.id))) console.log(`Descartada pelo Gemini: ${a.title} (${a.outlet})`);
    }
    const message = buildMessage(sections, summaries);
    if (message) await sendTelegramMessage(message);
    else console.log('Gemini descartou todas as notícias como fora do assunto.');
    await markAsUsed(all); // marca enviadas e descartadas (não reavalia amanhã); só depois do envio
    console.log('Rotina concluída com sucesso!');
    process.exit(0);
  } catch (error) {
    console.error('Falha na execução:', error.message);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
