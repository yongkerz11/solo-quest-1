import type { FinanceBudgetBucket } from './supabase-sync'

export interface ParsedFinanceReceipt {
  amount: number
  type: 'expense' | 'income'
  merchant: string
  sourceApp: string
  note: string
  suggestedBucketCategory: 'kebutuhan' | 'hiburan' | 'tabungan' | 'cicilan'
  confidence: 'high' | 'medium'
  rawSnippet: string
}

const SOURCE_APP_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'myBCA', regex: /\b(mybca|bca\s*mobile|m-bca|flazz|klikbca|bank\s*central\s*asia)\b/i },
  { name: "Livin' Mandiri", regex: /\b(livin|mandiri|livin'\s*by\s*mandiri)\b/i },
  { name: 'BRImo', regex: /\b(brimo|bank\s*bri|bri\s*virtual)\b/i },
  { name: 'BNI Mobile', regex: /\b(wondr|bni\s*mobile|bank\s*bni)\b/i },
  { name: 'SeaBank', regex: /\b(seabank|sea\s*bank)\b/i },
  { name: 'Bank Jago', regex: /\b(bank\s*jago|\bjago\b)\b/i },
  { name: 'blu', regex: /\b(blu\s*by\s*bca|bca\s*digital)\b/i },
  { name: 'GoPay', regex: /\b(gopay|gojek|gofood|goride|gocar)\b/i },
  { name: 'DANA', regex: /\b(dana\s*id|saldo\s*dana|bayar\s*pakai\s*dana|\bdana\b)\b/i },
  { name: 'OVO', regex: /\b(ovo\s*cash|ovo\s*points|\bovo\b)\b/i },
  { name: 'ShopeePay', regex: /\b(shopeepay|spaylater|shopee)\b/i },
  { name: 'QRIS', regex: /\b(qris)\b/i },
]

function detectSourceApp(text: string): string {
  for (const item of SOURCE_APP_PATTERNS) {
    if (item.regex.test(text)) return item.name
  }
  return 'Auto-Capture'
}

/**
 * Parse Indonesian Rupiah formatted strings like:
 * "35.000", "35,000", "1.250.000,00", "35000.00", "150000"
 */
function parseRupiahDigits(raw: string): number {
  let cleaned = raw.trim().replace(/\s+/g, '')
  if (!cleaned) return 0

  // Strip trailing decimals like ,00 or .00
  cleaned = cleaned.replace(/[,.]00$/, '')

  // If format is 125.000,50 -> drop decimal part after comma
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(cleaned)) {
    cleaned = cleaned.split(',')[0]
  } else if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(cleaned)) {
    cleaned = cleaned.split('.')[0]
  }

  const digits = cleaned.replace(/[^\d]/g, '')
  const num = parseInt(digits, 10)
  if (!Number.isFinite(num) || num <= 0) return 0
  // Guard against phone numbers / ref IDs (over 500 million Rupiah on a phone receipt)
  if (num > 500_000_000) return 0
  return num
}

/**
 * Extract the most likely transaction amount from noisy iOS Live Text OCR output.
 */
function extractBestAmount(lines: string[], fullText: string): { amount: number; confidence: 'high' | 'medium' } {
  interface Candidate {
    amount: number
    score: number
  }
  const candidates: Candidate[] = []

  const priorityKeywords = /(total\s*(bayar|pembayaran|transaksi|tagihan|harga)?|nominal|jumlah\s*(transfer|bayar|transaksi)?|amount|dibayar|pembayaran\s*berhasil|transfer\s*berhasil|berhasil\s*dibayar)/i
  const penaltyKeywords = /(saldo|balance|sisa\s*saldo|biaya\s*admin|admin\s*fee|potongan|diskon|cashback|poin|point|coins|koin|limit|no\.?\s*ref|referensi|id\s*transaksi|va\s*number|rekening)/i

  const rpRegex = /(?:rp\.?|idr)\s*[-+]?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d{3,9}(?:[.,]\d{1,2})?)/gi

  lines.forEach((line, idx) => {
    const prevLine = idx > 0 ? lines[idx - 1] : ''
    const nextLine = idx + 1 < lines.length ? lines[idx + 1] : ''
    const context = `${prevLine} ${line} ${nextLine}`

    let m: RegExpExecArray | null
    rpRegex.lastIndex = 0
    while ((m = rpRegex.exec(line)) !== null) {
      const amount = parseRupiahDigits(m[1])
      if (amount < 500) continue

      let score = 50
      if (priorityKeywords.test(line)) score += 45
      else if (priorityKeywords.test(prevLine)) score += 32

      if (penaltyKeywords.test(line)) score -= 55
      else if (penaltyKeywords.test(prevLine) && !priorityKeywords.test(line)) score -= 25

      // Main transaction amount on Indonesian receipts is usually in the top half
      if (idx <= Math.ceil(lines.length * 0.55)) score += 8
      // Larger realistic amount slightly preferred over tiny admin fee (e.g. Rp 2.500 vs Rp 150.000)
      if (amount >= 5000) score += 6
      if (amount === 2500 || amount === 6500 || amount === 1000 || amount === 1500) {
        if (/biaya|admin|fee/i.test(context)) score -= 45
      }

      candidates.push({ amount, score })
    }
  })

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score || b.amount - a.amount)
    return {
      amount: candidates[0].amount,
      confidence: candidates[0].score >= 60 ? 'high' : 'medium',
    }
  }

  // Fallback: look for formatted thousand-separated numbers (e.g. "35.000" or "125,000") near total/nominal
  const bareNumRegex = /\b(\d{1,3}(?:[.,]\d{3})+)\b/g
  lines.forEach((line, idx) => {
    const prevLine = idx > 0 ? lines[idx - 1] : ''
    if (penaltyKeywords.test(line)) return
    let m: RegExpExecArray | null
    bareNumRegex.lastIndex = 0
    while ((m = bareNumRegex.exec(line)) !== null) {
      const amount = parseRupiahDigits(m[1])
      if (amount < 1000) continue
      let score = 25
      if (priorityKeywords.test(line) || priorityKeywords.test(prevLine)) score += 35
      candidates.push({ amount, score })
    }
  })

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score || b.amount - a.amount)
    return { amount: candidates[0].amount, confidence: 'medium' }
  }

  // Last resort: check compact "35k" / "50rb" shorthand (e.g. manual quick shortcut text)
  const shorthand = fullText.match(/\b(\d{1,4}(?:[.,]\d)?)\s*(rb|ribu|k)\b/i)
  if (shorthand) {
    const base = parseFloat(shorthand[1].replace(',', '.'))
    const amount = Math.round(base * 1000)
    if (amount >= 500 && amount <= 500_000_000) {
      return { amount, confidence: 'medium' }
    }
  }

  return { amount: 0, confidence: 'medium' }
}

function detectTransactionType(fullText: string): 'expense' | 'income' {
  const lower = fullText.toLowerCase()
  const strongIncome =
    /(transfer\s*masuk|uang\s*masuk|dana\s*masuk|berhasil\s*diterima|kamu\s*menerima|anda\s*menerima|diterima\s*dari|terima\s*uang|kredit\s*rekening|gaji\s*masuk|pencairan\s*berhasil|refund\s*berhasil|cashback\s*diterima)/i
  const strongExpense =
    /(pembayaran\s*(qris\s*)?berhasil|bayar\s*berhasil|transfer\s*berhasil|transaksi\s*berhasil|berhasil\s*dibayar|berhasil\s*dikirim|debit|total\s*bayar|penerima|ke\s*rekening|merchant|qris)/i

  if (strongIncome.test(lower)) return 'income'
  if (strongExpense.test(lower)) return 'expense'
  if (/\+\s*rp\.?\s*\d/i.test(fullText)) return 'income'
  return 'expense'
}

function extractMerchant(lines: string[], sourceApp: string, type: 'expense' | 'income'): string {
  const labelRegex =
    /^(?:merchant|nama\s*merchant|penerima|tujuan|ke|kepada|bayar\s*ke|pembayaran\s*ke|dikirim\s*ke|pengirim|dari|toko|outlet|nama\s*penerima)\s*[:\-]?\s*(.*)$/i

  const noiseLine =
    /^(berhasil|sukses|transaksi\s*berhasil|pembayaran\s*berhasil|transfer\s*berhasil|detail\s*transaksi|rincian\s*transaksi|bagikan|selesai|tutup|unduh|simpan|bukti\s*transaksi|qris|idr|rp\.?|total|nominal|biaya\s*admin|metode\s*pembayaran|sumber\s*dana|tanggal|waktu|no\.?\s*ref|id\s*transaksi|\d{1,2}[:.]\d{2}|[\d\s.,:/-]+)$/i

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = line.match(labelRegex)
    if (match) {
      const inlineVal = (match[1] || '').trim()
      if (inlineVal.length >= 2 && !noiseLine.test(inlineVal) && !/^(rp|idr)\s*\d/i.test(inlineVal)) {
        return cleanMerchantName(inlineVal)
      }
      // Check next line (very common in vertical mobile receipts!)
      const next = (lines[i + 1] || '').trim()
      if (next.length >= 2 && !noiseLine.test(next) && !/^(rp|idr)\s*\d/i.test(next)) {
        return cleanMerchantName(next)
      }
    }
  }

  // Fallback: pick first clean merchant-like line (uppercase or title-cased text without currency/status noise)
  for (const line of lines) {
    if (line.length < 3 || line.length > 44) continue
    if (noiseLine.test(line)) continue
    if (/(rp\.?|idr)\s*\d/i.test(line)) continue
    if (/\b(mybca|livin|brimo|seabank|gopay|dana|ovo|shopeepay|mandiri|bca\s*mobile|bank\s*jago|wi-?fi|5g|4g|lte)\b/i.test(line)) continue
    if (/^\d{1,2}\s+(jan|feb|mar|apr|mei|may|jun|jul|agu|aug|sep|okt|oct|nov|des|dec)/i.test(line)) continue
    if (/[a-zA-Z]{3,}/.test(line)) {
      return cleanMerchantName(line)
    }
  }

  if (type === 'income') return `Pemasukan ${sourceApp}`
  return sourceApp !== 'Auto-Capture' ? `Transaksi ${sourceApp}` : 'Transaksi Auto-Capture'
}

function cleanMerchantName(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/^[•\-–—:|>]+/, '')
    .replace(/[•\-–—:|]+$/, '')
    .trim()
    .slice(0, 42)
}

function suggestBucketCategory(text: string): 'kebutuhan' | 'hiburan' | 'tabungan' | 'cicilan' {
  const lower = text.toLowerCase()
  if (/(cicilan|paylater|spaylater|kredivo|akulaku|kartu\s*kredit|angsuran|kpr)/i.test(lower)) {
    return 'cicilan'
  }
  if (/(tabungan|deposito|reksadana|bibit|saham|investasi|emas|saving)/i.test(lower)) {
    return 'tabungan'
  }
  if (
    /(kopi|coffee|starbucks|kenangan|fore|janji\s*jiwa|boba|mixue|chatime|netflix|spotify|youtube|bioskop|xxi|cgv|steam|game|valorant|mobile\s*legends|top\s*up\s*game|jajan|snack|cafe|kafe|dessert|bakery)/i.test(
      lower
    )
  ) {
    return 'hiburan'
  }
  return 'kebutuhan'
}

export function matchBucketId(
  buckets: FinanceBudgetBucket[],
  fullText: string,
  suggestedCategory: 'kebutuhan' | 'hiburan' | 'tabungan' | 'cicilan'
): string | undefined {
  if (!buckets || buckets.length === 0) return undefined
  const lower = fullText.toLowerCase()

  // Special check for transport / bills bucket if user has one
  if (/(gojek|goride|gocar|grab|maxim|uber|pertamina|shell|spbu|bensin|parkir|tol|kereta|mrt|transjakarta|pln|listrik|pdam|indihome|telkomsel|xl|indosat|pulsa|paket\s*data|tagihan)/i.test(lower)) {
    const transportBucket = buckets.find((b) => /(transport|tagihan|bensin|bill)/i.test(b.name))
    if (transportBucket) return transportBucket.id
  }

  const byCategory = buckets.find((b) => b.category === suggestedCategory)
  if (byCategory) return byCategory.id

  return buckets[0].id
}

export function parseIndonesianFinanceText(rawText: string): ParsedFinanceReceipt | null {
  const normalized = (rawText || '').replace(/\r/g, '\n').trim()
  if (!normalized) return null

  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const { amount, confidence } = extractBestAmount(lines, normalized)
  if (amount <= 0) return null

  const sourceApp = detectSourceApp(normalized)
  const type = detectTransactionType(normalized)
  const merchant = extractMerchant(lines, sourceApp, type)
  const suggestedBucketCategory = suggestBucketCategory(`${merchant} ${normalized}`)

  const prefix = sourceApp !== 'Auto-Capture' && !merchant.toLowerCase().includes(sourceApp.toLowerCase())
    ? `${sourceApp} • ${merchant}`
    : merchant

  return {
    amount,
    type,
    merchant,
    sourceApp,
    note: prefix.slice(0, 64),
    suggestedBucketCategory,
    confidence,
    rawSnippet: lines.slice(0, 4).join(' | ').slice(0, 140),
  }
}
