import Papa from "papaparse"

// Reads a CSV export's rows by column name, or throws wrongFile when it lacks one of the columns.
export async function parseCsv(file: File, columns: string[], wrongFile: string): Promise<Record<string, string>[]> {
  const { data, meta } = await new Promise<Papa.ParseResult<Record<string, string>>>((complete, error) => Papa.parse<Record<string, string>>(file, { header: true, skipEmptyLines: true, complete, error }))
  if (!columns.every(column => meta.fields?.includes(column))) throw new Error(wrongFile)
  return data
}
