(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ExcelReader = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_ENTRY_SIZE = 32 * 1024 * 1024;
  const MAX_TOTAL_SIZE = 96 * 1024 * 1024;
  const UTF8 = new TextDecoder('utf-8');

  function fail(message) {
    throw new Error(message);
  }

  function readU32(view, offset) {
    if (offset < 0 || offset + 4 > view.byteLength) fail('The Excel file has an invalid ZIP directory.');
    return view.getUint32(offset, true);
  }

  function decodeXml(value) {
    return value
      .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
        if (code[0] === '#') {
          const number = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
          return Number.isFinite(number) ? String.fromCodePoint(number) : entity;
        }
        return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[code.toLowerCase()];
      })
      .replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
  }

  function attributes(source) {
    const result = {};
    for (const match of source.matchAll(/([^\s=]+)\s*=\s*"([^"]*)"/g)) {
      result[match[1]] = decodeXml(match[2]);
    }
    return result;
  }

  function elementMatches(source, name) {
    const tag = `(?:[\\w.-]+:)?${name}`;
    const pattern = new RegExp(`<${tag}\\b([^>]*?)(?:\\/\\s*>|>([\\s\\S]*?)<\\/${tag}\\s*>)`, 'gi');
    return [...source.matchAll(pattern)].map((match) => ({
      attributes: attributes(match[1]),
      body: match[2] || '',
    }));
  }

  function elementBody(source, name) {
    const [match] = elementMatches(source, name);
    return match ? match.body : null;
  }

  function textRuns(source) {
    const tag = '(?:[\\w.-]+:)?t';
    const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'gi');
    return [...source.matchAll(pattern)].map((match) => decodeXml(match[1])).join('');
  }

  async function inflateRaw(bytes) {
    if (typeof module === 'object' && module.exports) {
      return new Uint8Array(require('node:zlib').inflateRawSync(bytes));
    }
    if (typeof DecompressionStream !== 'function') {
      fail('This browser cannot decompress Excel workbooks. Use a current version of Edge or Chrome.');
    }
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (error) {
      throw new Error(`The Excel workbook could not be decompressed: ${error.message}`);
    }
  }

  function createZipReader(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minimumEocd = Math.max(0, bytes.byteLength - 22 - 0xffff);
    let eocd = -1;
    for (let offset = bytes.byteLength - 22; offset >= minimumEocd; offset--) {
      if (readU32(view, offset) === 0x06054b50) {
        eocd = offset;
        break;
      }
    }
    if (eocd < 0) fail('The file is not a supported Excel workbook.');

    const disk = view.getUint16(eocd + 4, true);
    const directoryDisk = view.getUint16(eocd + 6, true);
    const entriesOnDisk = view.getUint16(eocd + 8, true);
    const entryCount = view.getUint16(eocd + 10, true);
    const directorySize = readU32(view, eocd + 12);
    const directoryOffset = readU32(view, eocd + 16);
    const commentLength = view.getUint16(eocd + 20, true);
    if (
      disk !== 0 ||
      directoryDisk !== 0 ||
      entriesOnDisk !== entryCount ||
      entryCount === 0xffff ||
      directoryOffset === 0xffffffff ||
      directorySize === 0xffffffff ||
      eocd + 22 + commentLength > bytes.byteLength ||
      directoryOffset + directorySize > eocd
    ) {
      fail('The Excel workbook uses an unsupported ZIP layout.');
    }

    const entries = new Map();
    let offset = directoryOffset;
    for (let index = 0; index < entryCount; index++) {
      if (readU32(view, offset) !== 0x02014b50) fail('The Excel file has an invalid ZIP directory.');
      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const compressedSize = readU32(view, offset + 20);
      const uncompressedSize = readU32(view, offset + 24);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const entryCommentLength = view.getUint16(offset + 32, true);
      const localOffset = readU32(view, offset + 42);
      const nameStart = offset + 46;
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        fail('The Excel workbook uses an unsupported ZIP64 archive.');
      }
      if (nameStart + nameLength + extraLength + entryCommentLength > bytes.byteLength) {
        fail('The Excel file has an invalid ZIP directory.');
      }
      const name = UTF8.decode(bytes.subarray(nameStart, nameStart + nameLength)).replace(/\\/g, '/');
      if (flags & 1) fail('Password-protected Excel workbooks are not supported.');
      if (uncompressedSize > MAX_ENTRY_SIZE) fail('The Excel workbook contains an oversized file entry.');
      if (name && !name.endsWith('/')) {
        entries.set(name, { method, compressedSize, uncompressedSize, localOffset });
      }
      offset = nameStart + nameLength + extraLength + entryCommentLength;
    }

    let totalSize = 0;
    return {
      has(path) {
        return entries.has(path);
      },
      async read(path) {
        const entry = entries.get(path);
        if (!entry) return null;
        totalSize += entry.uncompressedSize;
        if (totalSize > MAX_TOTAL_SIZE) fail('The Excel workbook is too large to read safely.');
        const local = entry.localOffset;
        if (readU32(view, local) !== 0x04034b50) fail('The Excel file has an invalid ZIP entry.');
        const nameLength = view.getUint16(local + 26, true);
        const extraLength = view.getUint16(local + 28, true);
        const start = local + 30 + nameLength + extraLength;
        const end = start + entry.compressedSize;
        if (end > bytes.byteLength) fail('The Excel file has an incomplete ZIP entry.');
        const compressed = bytes.subarray(start, end);
        let result;
        if (entry.method === 0) result = compressed;
        else if (entry.method === 8) result = await inflateRaw(compressed);
        else fail(`The Excel workbook uses an unsupported ZIP compression method (${entry.method}).`);
        if (result.byteLength !== entry.uncompressedSize) fail('The Excel file contains a damaged ZIP entry.');
        return result;
      },
    };
  }

  function resolveTarget(target) {
    if (target.startsWith('/')) return target.slice(1);
    const parts = ['xl'];
    for (const part of target.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    return parts.join('/');
  }

  function parseSharedStrings(xml) {
    return elementMatches(xml, 'si').map((item) => textRuns(item.body));
  }

  function parseCell(body, attrs, strings) {
    const value = elementBody(body, 'v');
    if (attrs.t === 'inlineStr') {
      const inline = elementBody(body, 'is');
      return inline === null ? '' : textRuns(inline);
    }
    if (value === null) return null;
    const decoded = decodeXml(value);
    if (attrs.t === 's') {
      const index = Number(decoded);
      if (!Number.isInteger(index) || index < 0 || index >= strings.length) {
        fail('The Excel workbook contains an invalid shared-string reference.');
      }
      return strings[index];
    }
    if (attrs.t === 'str') return decoded;
    if (attrs.t === 'b') return decoded === '1';
    if (attrs.t === 'e') fail(`The Excel workbook contains a cell error (${decoded}).`);
    if (decoded.trim() === '') return '';
    const number = Number(decoded);
    return Number.isFinite(number) ? number : decoded;
  }

  function parseWorksheet(xml, strings) {
    const sheetData = elementBody(xml, 'sheetData');
    if (sheetData === null) fail('An Excel worksheet has no sheet data.');
    return elementMatches(sheetData, 'row').map((rowMatch) => {
      const rowNumber = Number(rowMatch.attributes.r);
      if (!Number.isInteger(rowNumber) || rowNumber < 1) fail('An Excel worksheet contains an invalid row number.');
      const cells = {};
      for (const cellMatch of elementMatches(rowMatch.body, 'c')) {
        const reference = cellMatch.attributes.r || '';
        const column = /^([A-Z]+)/i.exec(reference);
        if (!column) fail(`An Excel worksheet contains an invalid cell reference (${reference}).`);
        cells[column[1].toUpperCase()] = parseCell(cellMatch.body, cellMatch.attributes, strings);
      }
      return { rowNumber, cells };
    });
  }

  async function readWorkbook(input) {
    const zip = createZipReader(input);
    const workbookBytes = await zip.read('xl/workbook.xml');
    const relationshipsBytes = await zip.read('xl/_rels/workbook.xml.rels');
    if (!workbookBytes || !relationshipsBytes) fail('The file is not a supported Excel workbook.');

    const workbookXml = UTF8.decode(workbookBytes);
    const relationshipsXml = UTF8.decode(relationshipsBytes);
    const relationships = new Map(
      elementMatches(relationshipsXml, 'Relationship').map((relationship) => [
        relationship.attributes.Id,
        relationship.attributes.Target,
      ])
    );
    const stringsBytes = await zip.read('xl/sharedStrings.xml');
    const strings = stringsBytes ? parseSharedStrings(UTF8.decode(stringsBytes)) : [];
    const sheetRefs = elementMatches(workbookXml, 'sheet');
    if (sheetRefs.length === 0) fail('The Excel workbook contains no worksheets.');

    const sheets = [];
    for (const sheet of sheetRefs) {
      const target = relationships.get(sheet.attributes['r:id']);
      if (!target) fail(`The Excel workbook has no worksheet data for "${sheet.attributes.name || 'a sheet'}".`);
      const worksheetPath = resolveTarget(target);
      const bytes = await zip.read(worksheetPath);
      if (!bytes) fail(`The Excel worksheet "${sheet.attributes.name || 'a sheet'}" could not be read.`);
      sheets.push({
        name: sheet.attributes.name || `Sheet ${sheets.length + 1}`,
        rows: parseWorksheet(UTF8.decode(bytes), strings),
      });
    }
    return { sheets };
  }

  return { readWorkbook };
});
