import { parseEmployeeFile, parseEmployeeRows, type EmployeeFileResult } from './banquetBucks.ts';

export async function readBanquetEmployeeFile(file: File): Promise<EmployeeFileResult> {
  if (/\.(csv|txt)$/i.test(file.name)) return parseEmployeeFile(await file.text());
  if (!/\.xlsx?$/i.test(file.name)) throw new Error('Choose an Excel (.xlsx or .xls), CSV or text file.');

  const XLSX = await import('xlsx');
  const workbook = XLSX.read(await file.arrayBuffer(), { cellDates: true, UTC: true });
  const sheetName = workbook.SheetNames.find((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
  if (!sheetName) throw new Error('The workbook needs a visible worksheet with employee names and bucks.');
  const rows = XLSX.utils.sheet_to_json<(string | number | boolean | Date)[]>(workbook.Sheets[sheetName], {
    header: 1, raw: true, defval: '', range: 0, blankrows: true,
  });
  return parseEmployeeRows(rows.map(row => row.map(cell =>
    cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell).trim()
  )));
}
