"use strict";

/**
 * Motor de busca da Wiki Desordem.
 * Funciona como script global no navegador (window.DesordemSearch) e como
 * módulo CommonJS nos testes de Node.js. Não depende de bibliotecas externas.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DesordemSearch = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  const SYNONYMS = {
    pv: ["vida"],
    hp: ["vida"],
    pm: ["mana"],
    pa: ["acao"],
    ca: ["defesa"],
    def: ["defesa"],
    atk: ["ataque"],
    cd: ["dificuldade"],
    int: ["inteligencia"],
    sab: ["sabedoria"],
    des: ["destreza"],
    con: ["constituicao"],
    car: ["carisma"],
    for: ["forca"],
    magia: ["magias", "arcane"],
    mana: ["mana"],
    ki: ["ki", "tecnicas"],
    condicao: ["condicoes"],
    classe: ["classes"],
    subclasse: ["subclasses"],
    item: ["itens", "equipamentos"],
    arma: ["armas", "equipamentos"],
    postura: ["posturas"],
    restricao: ["restricao celestial"],
  };

  const STOPWORDS = new Set(["de", "da", "do", "as", "os", "um", "uma", "para", "com", "no", "na", "e"]);

  function normalize(value) {
    return String(value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("pt-BR")
      .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function slugify(value) {
    return normalize(value).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "secao";
  }

  function tokenize(query) {
    return normalize(query)
      .split(/\s+/)
      .filter((token) => token.length >= 2 && !STOPWORDS.has(token));
  }

  function expandTokens(tokens) {
    const expanded = [];
    for (const token of tokens) {
      if (!expanded.includes(token)) expanded.push(token);
      for (const synonym of SYNONYMS[token] || []) {
        if (!expanded.includes(synonym)) expanded.push(synonym);
      }
    }
    return expanded;
  }

  function levenshtein(left, right, maxDistance = 2) {
    if (Math.abs(left.length - right.length) > maxDistance) return maxDistance + 1;
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let i = 1; i <= left.length; i += 1) {
      const current = [i];
      let rowMin = i;
      for (let j = 1; j <= right.length; j += 1) {
        const cost = left[i - 1] === right[j - 1] ? 0 : 1;
        current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
        rowMin = Math.min(rowMin, current[j]);
      }
      if (rowMin > maxDistance) return maxDistance + 1;
      previous = current;
    }
    return previous[right.length];
  }

  function words(value) {
    return normalize(value).split(/\s+/).filter(Boolean);
  }

  function fieldScore(field, token) {
    if (!field) return 0;
    const value = typeof field === "string" ? normalize(field) : "";
    const tokens = typeof field === "string" ? words(field) : [];
    if (value === token) return 12;
    if (value.startsWith(`${token} `)) return 9;
    if (tokens.includes(token)) return 7;
    for (const word of tokens) {
      if (word.startsWith(token) && token.length >= 3) return 5;
    }
    return 0;
  }

  function bestFieldScore(texts, token, weight) {
    let best = 0;
    for (const text of texts) {
      const score = fieldScore(text, token);
      if (score > best) best = score;
    }
    return best * weight;
  }

  function fuzzyScore(token, titleTokens, headingTokens, keywordTokens) {
    if (token.length < 4) return 0;
    const maxDistance = token.length >= 7 ? 2 : 1;
    for (const word of titleTokens) {
      if (levenshtein(token, word, maxDistance) <= maxDistance) return 8;
    }
    for (const word of headingTokens) {
      if (levenshtein(token, word, maxDistance) <= maxDistance) return 5;
    }
    for (const word of keywordTokens) {
      if (levenshtein(token, word, maxDistance) <= maxDistance) return 4;
    }
    return 0;
  }

  function prepare(document) {
    if (document.__prepared) return document;
    const headings = Array.isArray(document.headings) ? document.headings : [];
    document.__prepared = {
      titleWords: words(document.title),
      headingWords: headings.flatMap((heading) => words(heading.text)),
      sectionWords: words(document.section),
      keywordWords: words((document.keywords || []).join(" ")),
      contentWords: words(document.content),
    };
    return document;
  }

  function countOccurrences(tokens, target) {
    let count = 0;
    for (const token of tokens) {
      if (target.includes(token)) count += 1;
    }
    return Math.min(count, 3);
  }

  function firstMatchText(headings, tokens) {
    for (const heading of headings) {
      const value = normalize(heading.text);
      if (tokens.some((token) => value.includes(token))) return heading.text;
    }
    return "";
  }

  function makeSnippet(content, tokens, size = 180) {
    const text = String(content || "");
    if (!text) return "";
    const normalized = normalize(text);
    let position = -1;
    for (const token of tokens) {
      const found = normalized.indexOf(token);
      if (found >= 0 && (position < 0 || found < position)) position = found;
    }
    if (position < 0) return text.slice(0, size).trim();
    const start = Math.max(0, position - 55);
    const end = Math.min(text.length, position + size);
    return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
  }

  function searchWiki(query, documents, options = {}) {
    const tokens = expandTokens(tokenize(query || ""));
    if (!tokens.length || !Array.isArray(documents)) return [];
    const limit = options.limit || 12;
    const originalTokens = tokenize(query || "");
    const results = [];

    for (const document of documents) {
      prepare(document);
      const prepared = document.__prepared;
      const headings = Array.isArray(document.headings) ? document.headings : [];
      const titleText = String(document.title || "");
      const headingTexts = headings.map((heading) => heading.text);
      const content = String(document.content || "");
      let score = 0;
      let matched = 0;

      for (const token of tokens) {
        let tokenScore = bestFieldScore([titleText], token, 9);
        tokenScore = Math.max(tokenScore, bestFieldScore(headingTexts, token, 5));
        tokenScore = Math.max(tokenScore, bestFieldScore([document.section], token, 3));
        tokenScore = Math.max(tokenScore, bestFieldScore(prepared.keywordWords, token, 3));
        const occurrences = countOccurrences([token], prepared.contentWords);
        tokenScore = Math.max(tokenScore, occurrences * 2);
        if (!tokenScore) {
          tokenScore = fuzzyScore(
            token,
            prepared.titleWords,
            prepared.headingWords,
            prepared.keywordWords
          );
        }
        if (tokenScore > 0) {
          score += tokenScore;
          matched += 1;
        }
      }

      if (!matched) continue;
      if (matched === originalTokens.length) score += 12;
      if (originalTokens.length > 1 && normalize(titleText).includes(normalize(query))) score += 14;

      const matchedHeading = firstMatchText(headings, tokens);
      results.push({
        path: document.path,
        title: document.title,
        section: document.section,
        kind: document.kind || "pagina",
        score,
        matched,
        headingId: matchedHeading ? (headings.find((h) => h.text === matchedHeading) || {}).id : "",
        headingText: matchedHeading,
        snippet: makeSnippet(content, tokens),
      });
    }

    return results
      .sort((left, right) => right.score - left.score || String(left.title).localeCompare(String(right.title), "pt-BR"))
      .slice(0, limit);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function highlight(value, query) {
    const tokens = expandTokens(tokenize(query || ""));
    const text = String(value ?? "");
    if (!tokens.length || !text) return escapeHtml(text);

    let output = "";
    let cursor = 0;
    const pattern = /[\p{L}\p{N}_-]+/gu;
    let match = pattern.exec(text);
    while (match) {
      const word = match[0];
      const normalized = normalize(word);
      const isHit = tokens.some((token) => normalized === token || (token.length >= 3 && normalized.startsWith(token)));
      output += escapeHtml(text.slice(cursor, match.index));
      output += isHit ? `<mark class="wiki-hit">${escapeHtml(word)}</mark>` : escapeHtml(word);
      cursor = match.index + word.length;
      match = pattern.exec(text);
    }
    output += escapeHtml(text.slice(cursor));
    return output;
  }

  return {
    normalize,
    slugify,
    tokenize,
    expandTokens,
    levenshtein,
    searchWiki,
    highlight,
    makeSnippet,
  };
});
