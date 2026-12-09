import crypto from 'crypto';
import { pathToFileURL } from 'url';
import admin from 'firebase-admin';
import Parser from 'rss-parser';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const parser = new Parser({ timeout: 15000 });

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

// Cada tópico vira uma busca própria; `match` garante que o título realmente fala do assunto.
export const TOPICS = [
  { key: 'consorcio', label: '📊 CONSÓRCIO', query: 'consórcio when:2d', match: /cons[óo]rcio/i, max: 5 },
  { key: 'ademicon', label: '🏢 ADEMICON', query: 'ademicon when:7d', match: /ademicon/i, max: 3 }
];

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export const feedUrl = (query) => {
  const sites = TRUSTED_DOMAINS.map(d => `site:${d}`).join(' OR ');
  return `https://news.google.com/rss/search?q=${encodeURIComponent(`${query} (${sites})`)}&hl=pt-BR&gl=BR&ceid=BR:pt-419`;
};

function checkEnv() {
  const missing = Object.entries({ TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, FIREBASE_SERVICE_ACCOUNT })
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
    .filter(item => item.title && item.link && isTrusted(item.sourceUrl) && topic.match.test(item.title))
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

async function pickUnused(candidates, max) {
  if (!candidates.length) return [];
  const refs = candidates.map(c => getDb().collection(NOTICIAS_COLLECTION).doc(c.id));
  const snaps = await getDb().getAll(...refs); // uma leitura em lote
  return candidates.filter((c, i) => !snaps[i].exists).slice(0, max);
}

export function buildMessage(sections, date = new Date()) {
  const day = date.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const parts = [`🗞️ Radar Consórcio — ${day}`];
  for (const { topic, articles } of sections) {
    if (!articles.length) continue;
    parts.push(`\n${topic.label}`);
    articles.forEach(a => parts.push(`\n• ${a.title}\n${a.outlet ? `${a.outlet} — ` : ''}${a.link}`));
  }
  return parts.join('\n');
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
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: chunk, disable_web_page_preview: true })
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
      const articles = await pickUnused(toCandidates(feed.items || [], topic), topic.max);
      console.log(`${topic.key}: ${articles.length} notícia(s) inédita(s) de fontes confiáveis.`);
      sections.push({ topic, articles });
    }
    if (!anyFeedOk) throw new Error('Todas as buscas de notícias falharam.');

    const all = sections.flatMap(s => s.articles);
    if (!all.length) {
      console.log('Nenhuma notícia inédita hoje.');
      process.exit(0);
    }

    await sendTelegramMessage(buildMessage(sections));
    await markAsUsed(all); // só marca depois de enviar, para não perder notícia se o envio falhar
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
