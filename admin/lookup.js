// ISBNから書誌情報を取得する（ブラウザから直接APIを呼び出す）。
// 1) 国立国会図書館サーチ（NDL SRU、CORS対応・キー不要）を最優先
// 2) 見つからなければ openBD（日本語書籍向け）
// 3) それでも見つからなければ Google Books API
// 必要なのは タイトル・著者・発行年 のみなので、発行日文字列からは年だけを取り出す。

const NDL_SRU_URL =
  'https://ndlsearch.ndl.go.jp/api/sru?operation=searchRetrieve&recordSchema=dcndl&recordPacking=xml&maximumRecords=1&query=isbn=';
const OPENBD_URL = 'https://api.openbd.jp/v1/get?isbn=';
const GOOGLE_BOOKS_URL = 'https://www.googleapis.com/books/v1/volumes?q=isbn:';

function normalizeIsbn(raw) {
  let isbn = (raw || '').toUpperCase().replace(/[^0-9X]/g, '');
  if (isbn.length === 10) {
    isbn = isbn10to13(isbn);
  }
  return /^\d{13}$/.test(isbn) ? isbn : null;
}

function isbn10to13(isbn10) {
  const core = '978' + isbn10.substring(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += parseInt(core[i], 10) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return core + String(check);
}

function extractYear(dateStr) {
  if (!dateStr) return null;
  const m = String(dateStr).match(/(\d{4})/);
  return m ? m[1] : null;
}

// openBDの著者名はONIXの生データに近く、複数の寄与者がスペース区切りで連結され、
// それぞれが「姓,名」や「姓,名,生没年」の形式になっている。
// 「／著」のような役割表記は基本的に不要だが、翻訳書の「／訳」は訳者を示す重要な情報なので残す。
// 生没年は除去し、姓名を区切るカンマは詰めて連結し、複数著者は全角「，」で区切る。
function cleanAuthorName(raw) {
  if (!raw) return raw;
  const contributors = raw
    .split(/\s+/)
    .filter(Boolean)
    .map(cleanContributorToken);
  return contributors.join('，') || null;
}

function cleanContributorToken(token) {
  // 「／訳」（共訳なども含む）は残し、それ以外の「／著」等の役割表記は削除する
  let t = token.replace(/／([^\s、,]*)/g, (m, role) => (role.includes('訳') ? m : ''));
  t = t.replace(/,?\d{3,4}-(\d{3,4})?/g, ''); // 生没年（例: ,1984- や ,1922-2010）を除去
  t = t.replace(/,/g, ''); // 「姓,名」区切りのカンマを詰める（スペースは入れない）
  return t;
}

// NDLのdc:creatorは「斎藤康毅 著」のように末尾に役割語が付く。
// 「訳」を含む役割（訳・共訳・編訳など）は残し、それ以外（著・編・共著など）は削除する。
function cleanNdlCreator(raw) {
  const t = (raw || '').trim();
  // 役割語は「著」「[著]」「(編著)」のように角括弧・丸括弧で囲まれることがある
  const m = t.match(/^(.*?)[\s　]*[[［(（]?(著|編著|共著|編|訳|共訳|編訳)[\]］)）]?$/);
  if (!m) return t || null;
  const name = m[1].trim();
  const role = m[2];
  return (role.includes('訳') ? `${name}${role}` : name) || null;
}

// NDLはバッチアクセス直後などに一時的なレート制限(429)を返すことがある。
// ブラウザ側ではNDLが429にCORSヘッダーを付けないため「ネットワークエラー」としてしか
// 見えず、ステータスコードで判別できない。そのため429かどうかにかかわらず、
// fetch自体が失敗した場合も含めて間隔を空けながら複数回リトライする。
async function fetchWithRetry(url, { timeoutMs = 8000, retries = 4 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 429 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt))); // 1s,2s,4s,8s...
        continue;
      }
    }
  }
  throw lastErr || new Error('リクエストに失敗しました');
}

function isInsidePartInformation(el) {
  for (let p = el.parentNode; p && p.nodeType === 1; p = p.parentNode) {
    if (p.nodeName === 'dcndl:partInformation') return true;
  }
  return false;
}

async function lookupNDL(isbn) {
  const res = await fetchWithRetry(NDL_SRU_URL + encodeURIComponent(isbn));
  if (!res.ok) return null;
  const text = await res.text();
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) return null;

  const numberOfRecords = doc.getElementsByTagName('numberOfRecords')[0];
  if (!numberOfRecords || numberOfRecords.textContent === '0') return null;

  const titleEl = doc.getElementsByTagName('dcterms:title')[0];
  const title = titleEl ? titleEl.textContent.trim() : '';
  if (!title) return null;

  // 論文集などでは各章（dcndl:partInformation）にも dc:creator があるので、
  // 章の執筆者は除き、本全体の著者（BibResource直下の dc:creator）だけを使う。
  // 「橋本健二, 浅川達人 編著」のように1要素に複数人が入るので、人ごとに分けて重複を除く。
  const creators = [];
  for (const el of Array.from(doc.getElementsByTagName('dc:creator'))) {
    if (isInsidePartInformation(el)) continue;
    const cleaned = cleanNdlCreator(el.textContent);
    if (!cleaned) continue;
    for (const name of cleaned.split(/\s*[,，]\s*/)) {
      if (name && !creators.includes(name)) creators.push(name);
    }
  }
  const author = creators.length ? creators.join('，') : null;

  const issuedEl = doc.getElementsByTagName('dcterms:issued')[0];
  const dateEl = doc.getElementsByTagName('dcterms:date')[0];
  const yearMatch = (issuedEl && issuedEl.textContent.match(/\d{4}/)) ||
    (dateEl && dateEl.textContent.match(/\d{4}/));
  const year = yearMatch ? yearMatch[0] : null;

  // NDLC（国立国会図書館分類）は dcterms:subject の rdf:resource が
  // .../class/ndlc/XXXX の形式になっている
  let ndlc = null;
  const subjects = doc.getElementsByTagName('dcterms:subject');
  for (const subj of subjects) {
    const resource = subj.getAttribute('rdf:resource') || '';
    const m = resource.match(/\/class\/ndlc\/([A-Za-z0-9.]+)/);
    if (m) {
      ndlc = m[1];
      break;
    }
  }

  return { title, author, year, ndlc };
}

async function lookupIsbn(isbnRaw) {
  const isbn = normalizeIsbn(isbnRaw);
  if (!isbn) {
    throw new Error('ISBNの形式が正しくありません');
  }

  const book = { isbn, title: null, author: null, year: null, ndlc: null, source: null };

  try {
    const ndl = await lookupNDL(isbn);
    if (ndl) {
      book.title = ndl.title;
      book.author = ndl.author;
      book.year = ndl.year;
      book.ndlc = ndl.ndlc;
      book.source = 'ndl';
    }
  } catch (e) {
    // NDLに到達できない場合はopenBD/Google Booksで続行
  }

  if (!book.title) {
    try {
      const res = await fetch(OPENBD_URL + encodeURIComponent(isbn));
      if (res.ok) {
        const data = await res.json();
        if (data && data[0]) {
          const summary = data[0].summary || {};
          book.title = summary.title || null;
          book.author = cleanAuthorName(summary.author);
          book.year = extractYear(summary.pubdate);
          book.source = 'openbd';
        }
      }
    } catch (e) {
      // ネットワークエラー時はGoogle Booksのみで続行
    }
  }

  if (!book.title) {
    try {
      const res = await fetch(GOOGLE_BOOKS_URL + encodeURIComponent(isbn));
      if (res.ok) {
        const data = await res.json();
        const info = data.items && data.items[0] && data.items[0].volumeInfo;
        if (info) {
          book.title = book.title || info.title || null;
          if (!book.author && info.authors) {
            book.author = info.authors.join('，');
          }
          book.year = book.year || extractYear(info.publishedDate);
          book.source = book.source ? book.source + '+google_books' : 'google_books';
        }
      }
    } catch (e) {
      // 両方失敗した場合は手動入力にフォールバック
    }
  }

  book.found = !!book.title;
  return book;
}
