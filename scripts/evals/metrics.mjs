export function sum(records, field, invalid, integer = false) {
  if (records.some(record => record[field] === null)) return null
  const total = records.reduce((value, record) => value + record[field], 0)
  if (!Number.isFinite(total) || (integer && !Number.isSafeInteger(total))) {
    invalid(`${field} aggregate is not representable`)
  }
  return total
}

export function ratio(denominator, numerator, invalid) {
  if (denominator === null || numerator === null || denominator <= 0) return null
  const value = numerator / denominator
  if (!Number.isFinite(value)) invalid('metric ratio is not representable')
  return value
}
