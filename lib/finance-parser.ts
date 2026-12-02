import type { FinanceBankAccount, FinanceBudgetBucket } from './supabase-sync'

export interface ParsedFinanceReceipt {
  amount: number
  type: 'expense' | 'income' | 'transfer'
  merchant: string
  sourceApp: string
  fromBankHint?: string
  toBankHint?: string
  note: string
  suggestedBucketCategory: 'kebutuhan' | 'hiburan' | 'tabungan' | 'cicilan'
  confidence: 'high' | 'medium'
  rawSnippet: string
}

const SOURCE_APP_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'myBCA', regex: /\b(mybca|klikbca)\b/i },
  { name: 'BCA QRIS', regex: /\b(bca\s*mobile|m-bca|flazz|bank\s*central\s*asia|\bbca\b)\b/i },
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
  // BCA Mobile QRIS signature (even when watermark 'BCA' is faint in OCR)
  if (/\bpengakuisisi\b/i.test(text) && /\b(customer\s*pan|merchant\s*pan|rrn)\b/i.test(text)) {
    if (/\bbca\b/i.test(text) || /\bpembayaran\s*qris\s*berhasil\b/i.test(text)) {
      return 'BCA QRIS'
    }
  }

  // Strip acquirer/pengakuisisi value (e.g. "Pengakuisisi GOPAY") so merchant's QRIS acquirer isn't mistaken for user's app
  const cleanedForApp = text
    .replace(/pengakuisisi\s*[:\-]?\s*[a-z0-9\s.'-]+/gi, '')
    .replace(/acquirer\s*[:\-]?\s*[a-z0-9\s.'-]+/gi, '')

  for (const item of SOURCE_APP_PATTERNS) {
    if (item.regex.test(cleanedForApp)) {
      if (item.name === 'BCA QRIS' && !/\bqris\b/i.test(text)) return 'BCA'
      return item.name
    }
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

function detectTransactionType(fullText: string, lines: string[]): 'expense' | 'income' {
  const lower = fullText.toLowerCase()
  let incomeScore = 0
  let expenseScore = 0

  // 1. Highest priority: explicit +/- currency signs (e.g. Livin' Mandiri "+Rp 500.000" / "-Rp 35.000", GoPay, SeaBank, Jago)
  if (/(?:^|[\s(])\+\s*(?:rp\.?|idr)?\s*\d{1,3}(?:[.,]\d{3})+/im.test(fullText) || /(?:rp\.?|idr)\s*\+\s*\d/i.test(fullText)) {
    incomeScore += 95
  }
  if (/(?:^|[\s(])[-−–]\s*(?:rp\.?|idr)\s*\d/im.test(fullText) || /(?:rp\.?|idr)\s*[-−]\s*\d/i.test(fullText)) {
    expenseScore += 95
  }

  // 2. Bank Mutasi CR (Credit = Masuk) vs DB (Debit = Keluar) markers (BCA, myBCA, Mandiri, BNI, BRI)
  const hasCr = lines.some((l) => /\b\d[\d.,]*\s*cr\b/i.test(l) || /\bcr\s*(?:rp\.?|idr)?\s*\d/i.test(l) || /^cr$/i.test(l))
  const hasDb = lines.some((l) => /\b\d[\d.,]*\s*db\b/i.test(l) || /\bdb\s*(?:rp\.?|idr)?\s*\d/i.test(l) || /^db$/i.test(l))
  if (hasCr && !hasDb) incomeScore += 90
  if (hasDb && !hasCr) expenseScore += 90

  // 3. Explicit Indonesian & English Income phrases
  const strongIncomePatterns: Array<{ re: RegExp; weight: number }> = [
    { re: /\b(transfer\s*masuk|uang\s*masuk|dana\s*masuk|saldo\s*masuk|masuk\s*ke\s*rekening|pemasukan|incoming\s*transfer)\b/i, weight: 85 },
    { re: /\b(berhasil\s*diterima|kamu\s*menerima|anda\s*menerima|diterima\s*dari|terima\s*uang|terima\s*transfer|pembayaran\s*diterima|received\s*from|you\s*received)\b/i, weight: 80 },
    { re: /\b(top\s*up\s*berhasil|isi\s*saldo\s*berhasil|saldo\s*bertambah|setor\s*tunai|pencairan\s*berhasil|refund\s*berhasil|cashback\s*(berhasil|diterima)|bunga\s*tabungan|gaji\s*masuk|payroll)\b/i, weight: 75 },
    { re: /\b(mutasi\s*kredit|kredit\s*rekening|transaksi\s*kredit|credited)\b/i, weight: 70 },
    { re: /\b(transfer\s*dari|diterima|pengirim)\b/i, weight: 30 },
  ]
  for (const p of strongIncomePatterns) {
    if (p.re.test(lower)) incomeScore += p.weight
  }

  // 4. Explicit Indonesian & English Expense phrases (NOTE: exclude neutral words like "Transfer Berhasil" / "Penerima"!)
  const strongExpensePatterns: Array<{ re: RegExp; weight: number }> = [
    { re: /\b(uang\s*keluar|dana\s*keluar|transfer\s*keluar|pengeluaran|outgoing\s*transfer)\b/i, weight: 85 },
    { re: /\b(m-transfer|transfer\s*antar\s*rekening|transfer\s*bca\s*virtual\s*account|transfer\s*virtual\s*account)\b/i, weight: 85 },
    { re: /^ke\s+\d{6,}/im, weight: 80 },
    { re: /\b(pembayaran\s*(qris\s*)?berhasil|pembayaran\s*ke|bayar\s*ke|bayar\s*berhasil|berhasil\s*dibayar|berhasil\s*dikirim|dibayar\s*ke|dikirim\s*ke)\b/i, weight: 75 },
    { re: /\b(qris|pengakuisisi|merchant\s*pan|total\s*bayar|total\s*pembayaran|total\s*tagihan|tarik\s*tunai|pembelian\s*berhasil)\b/i, weight: 65 },
    { re: /\b(mutasi\s*debit|debit\s*rekening|transaksi\s*debit|debited)\b/i, weight: 70 },
  ]
  for (const p of strongExpensePatterns) {
    if (p.re.test(lower)) expenseScore += p.weight
  }

  if (incomeScore > expenseScore) return 'income'
  return 'expense'
}

function extractMerchant(lines: string[], sourceApp: string, type: 'expense' | 'income'): string {
  const labelRegex =
    /^(?:merchant|nama\s*merchant|penerima|tujuan|ke|kepada|bayar\s*ke|pembayaran\s*ke|dikirim\s*ke|pengirim|dari|toko|outlet|nama\s*penerima)\s*[:\-]?\s*(.*)$/i

  const tableLabelLine =
    /^(pengakuisisi|acquirer|lokasi\s*merchant|lokasi|kota\s*merchant|merchant\s*pan|customer\s*pan|terminal\s*id|merchant\s*id|dari|ke|kepada|pembayaran\s*ke|penerima|tujuan|rrn|ref|no\.?\s*ref|referensi|id\s*transaksi|tanggal|waktu|nominal|total|total\s*bayar|total\s*pembayaran|biaya\s*admin|metode\s*pembayaran|sumber\s*dana|status|jenis\s*transaksi|catatan|berita)$/i

  const noiseLine =
    /^(berhasil|sukses|ok|back|qr|bca|mybca|gopay|dana|ovo|shopeepay|mandiri|brimo|seabank|jago|wib|wita|wit|transaksi\s*berhasil|pembayaran\s*(qris\s*)?berhasil|transfer\s*berhasil|detail\s*transaksi|rincian\s*transaksi|bagikan|selesai|tutup|unduh|simpan|bukti\s*transaksi|qris|idr|rp\.?|total|nominal|biaya\s*admin|metode\s*pembayaran|sumber\s*dana|tanggal|waktu|no\.?\s*ref|id\s*transaksi|monday|tuesday|wednesday|thursday|friday|saturday|sunday|senin|selasa|rabu|kamis|jumat|sabtu|minggu|\d{1,2}[:.]\d{2}|[\d\s.,:/-]+)$/i

  const isValidMerchantCandidate = (val: string): boolean => {
    const t = val.trim()
    if (t.length < 2 || t.length > 48) return false
    if (tableLabelLine.test(t) || noiseLine.test(t)) return false
    if (/^(rp\.?|idr)\s*\d/i.test(t)) return false
    if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(t)) return false
    if (/^\d{4,}\*+\d+/.test(t)) return false // masked account/card number like 8720****61
    if (/^[A-Z0-9]{16,}$/.test(t)) return false // long ref hex/alphanumeric string
    if (/\b(jakarta|bandung|surabaya|bekasi|tangerang|depok|bogor|medan|semarang|makassar|yogyakarta|bali)\b.*\b(id|indonesia|\d{5})\b/i.test(t)) return false
    return /[a-zA-Z]{2,}/.test(t)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = line.match(labelRegex)
    if (match) {
      const inlineVal = (match[1] || '').trim()
      if (isValidMerchantCandidate(inlineVal)) {
        return cleanMerchantName(inlineVal)
      }

      // Case A: Row-wise OCR -> value is on the very next line
      const next = (lines[i + 1] || '').trim()
      if (isValidMerchantCandidate(next)) {
        return cleanMerchantName(next)
      }

      // Case B: Column-wise iOS Live Text OCR (e.g. BCA Mobile QRIS 2-column table)
      // Left column labels are listed consecutively, followed immediately by right column values!
      if (tableLabelLine.test(next)) {
        let j = i + 1
        while (j < lines.length && (tableLabelLine.test(lines[j]) || noiseLine.test(lines[j]))) {
          j++
        }
        if (j < lines.length && isValidMerchantCandidate(lines[j])) {
          return cleanMerchantName(lines[j])
        }
      }
    }
  }

  // Fallback: pick first clean merchant-like line
  for (const line of lines) {
    if (!isValidMerchantCandidate(line)) continue
    if (/(rp\.?|idr)\s*\d/i.test(line)) continue
    if (/\b(mybca|livin|brimo|seabank|gopay|dana|ovo|shopeepay|mandiri|bca\s*mobile|bank\s*jago|wi-?fi|5g|4g|lte)\b/i.test(line)) continue
    if (/^\d{1,2}\s+(jan|feb|mar|apr|mei|may|jun|jul|agu|aug|sep|okt|oct|nov|des|dec)/i.test(line)) continue
    return cleanMerchantName(line)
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

export function matchAccountId(
  accounts: FinanceBankAccount[] | undefined,
  sourceApp: string,
  fullText: string
): string | undefined {
  if (!accounts || accounts.length === 0) return undefined
  const combined = `${sourceApp} ${fullText}`.toLowerCase()

  // Prioritize explicit sourceApp detection first (most accurate for Livin' Mandiri vs BCA QRIS)
  const srcLower = sourceApp.toLowerCase()
  if (srcLower.includes('mandiri') || srcLower.includes('livin')) {
    const mandiri = accounts.find((a) => /mandiri|livin/i.test(a.name) || a.id === 'acc-mandiri')
    if (mandiri) return mandiri.id
  }
  if (srcLower.includes('bca') || srcLower.includes('blu')) {
    const bca = accounts.find((a) => /\bbca\b|mybca|blu/i.test(a.name) || a.id === 'acc-bca')
    if (bca) return bca.id
  }

  // Fallback: match any user-defined account name inside receipt text
  for (const acc of accounts) {
    const cleanName = acc.name.trim().toLowerCase()
    if (cleanName.length >= 3 && combined.includes(cleanName)) {
      return acc.id
    }
  }
  return undefined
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

function extractFieldByLabels(
  lines: string[],
  labelRegex: RegExp,
  tableLabelLine: RegExp,
  noiseLine: RegExp,
  isValidCandidate: (val: string) => boolean
): string | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = line.match(labelRegex)
    if (match) {
      const inlineVal = (match[1] || '').trim()
      if (isValidCandidate(inlineVal)) {
        return cleanMerchantName(inlineVal)
      }
      const next = (lines[i + 1] || '').trim()
      if (isValidCandidate(next)) {
        return cleanMerchantName(next)
      }
      if (tableLabelLine.test(next)) {
        let j = i + 1
        while (j < lines.length && (tableLabelLine.test(lines[j]) || noiseLine.test(lines[j]))) {
          j++
        }
        if (j < lines.length && isValidCandidate(lines[j])) {
          return cleanMerchantName(lines[j])
        }
      }
    }
  }
  return null
}

function matchesOwnerName(partyName: string | null, ownerNames: string[]): boolean {
  if (!partyName || !ownerNames.length) return false
  const normParty = partyName.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
  if (normParty.length < 4) return false

  for (const rawOwner of ownerNames) {
    const normOwner = rawOwner.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()
    if (normOwner.length < 4) continue
    if (normParty.includes(normOwner)) return true
    if (normParty.length >= 6 && normOwner.includes(normParty)) return true

    const ownerWords = normOwner.split(' ').filter((w) => w.length >= 3)
    const partyWords = normParty.split(' ').filter((w) => w.length >= 3)
    const overlap = ownerWords.filter((w) => partyWords.includes(w))
    if (ownerWords.length >= 2 && overlap.length >= 2) return true
    if (ownerWords.length === 1 && overlap.length === 1 && ownerWords[0].length >= 5) return true
  }
  return false
}

export function parseIndonesianFinanceText(
  rawText: string,
  options?: { ownerNames?: string[] }
): ParsedFinanceReceipt | null {
  const normalized = (rawText || '').replace(/\r/g, '\n').trim()
  if (!normalized) return null

  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const { amount, confidence } = extractBestAmount(lines, normalized)
  if (amount <= 0) return null

  const sourceApp = detectSourceApp(normalized)
  let type = detectTransactionType(normalized, lines)

  const tableLabelLine =
    /^(pengakuisisi|acquirer|lokasi\s*merchant|lokasi|kota\s*merchant|merchant\s*pan|customer\s*pan|terminal\s*id|merchant\s*id|dari|ke|kepada|pembayaran\s*ke|penerima|tujuan|rrn|ref|no\.?\s*ref|referensi|id\s*transaksi|tanggal|waktu|nominal|total|total\s*bayar|total\s*pembayaran|total\s*transaksi|biaya\s*admin|metode\s*pembayaran|metode\s*transfer|sumber\s*dana|rekening\s*sumber|pengirim|status|jenis\s*transaksi|catatan|berita)$/i
  const noiseLine =
    /^(berhasil|sukses|ok|back|qr|bca|mybca|gopay|dana|ovo|shopeepay|mandiri|brimo|seabank|jago|wib|wita|wit|transaksi\s*berhasil|pembayaran\s*(qris\s*)?berhasil|transfer\s*berhasil!?|transfer\s*rupiah|detail\s*transaksi|rincian\s*transaksi|bagikan|selesai|tutup|unduh|simpan|bukti\s*transaksi|qris|idr|rp\.?|total|nominal|biaya\s*admin|metode\s*pembayaran|sumber\s*dana|tanggal|waktu|no\.?\s*ref|id\s*transaksi|\d{1,2}[:.]\d{2}|[\d\s.,:/-]+)$/i
  const isValidParty = (val: string): boolean => {
    const t = val.trim()
    if (t.length < 2 || t.length > 48) return false
    if (tableLabelLine.test(t) || noiseLine.test(t)) return false
    if (/^(rp\.?|idr)\s*\d/i.test(t)) return false
    if (/^\d{4,}\*+\d+/.test(t) || /^bank\s+[a-z]+\s*-/i.test(t)) return false
    return /[a-zA-Z]{2,}/.test(t)
  }

  const recipient = extractFieldByLabels(
    lines,
    /^(?:penerima|nama\s*penerima|tujuan|pembayaran\s*ke|bayar\s*ke|dikirim\s*ke|kepada|ke|merchant|nama\s*merchant)\s*[:\-]?\s*(.*)$/i,
    tableLabelLine,
    noiseLine,
    isValidParty
  )
  const sender = extractFieldByLabels(
    lines,
    /^(?:rekening\s*sumber|sumber\s*dana|pengirim|nama\s*pengirim|dari)\s*[:\-]?\s*(.*)$/i,
    tableLabelLine,
    noiseLine,
    isValidParty
  )

  const ownerNames = (options?.ownerNames || []).map((s) => s.trim()).filter((s) => s.length >= 3)
  let merchant = extractMerchant(lines, sourceApp, type)
  let finalType: 'expense' | 'income' | 'transfer' = type
  let fromBankHint: string | undefined
  let toBankHint: string | undefined

  const detectBankHintFromSnippet = (snippet: string): string | undefined => {
    const l = snippet.toLowerCase()
    if (/\bmandiri\b|livin/.test(l)) return 'mandiri'
    if (/\bbca\b|mybca|blu/.test(l)) return 'bca'
    if (/seabank|sea\s*bank/.test(l)) return 'seabank'
    if (/gopay/.test(l)) return 'gopay'
    if (/\bdana\b/.test(l)) return 'dana'
    if (/\bovo\b/.test(l)) return 'ovo'
    if (/jago/.test(l)) return 'jago'
    return undefined
  }

  if (ownerNames.length > 0) {
    const recipientIsOwner = matchesOwnerName(recipient, ownerNames)
    const senderIsOwner = matchesOwnerName(sender, ownerNames)
    const isOutgoingReceipt = /\bm-transfer\b/i.test(normalized) || /^ke\s+\d{6,}/im.test(normalized)

    if ((recipientIsOwner && senderIsOwner) || (recipientIsOwner && !sender && isOutgoingReceipt)) {
      finalType = 'transfer'
      fromBankHint = detectBankHintFromSnippet(sourceApp)
      // Look at lines near Penerima/Tujuan to detect destination bank
      const recIdx = lines.findIndex((l) => /^(penerima|tujuan|ke)\b/i.test(l))
      if (recIdx >= 0) {
        const nearRec = lines.slice(recIdx, recIdx + 4).join(' ')
        toBankHint = detectBankHintFromSnippet(nearRec)
      }
      if (fromBankHint && toBankHint && fromBankHint !== toBankHint) {
        const fLabel = fromBankHint === 'bca' ? 'BCA' : fromBankHint === 'mandiri' ? 'Mandiri' : fromBankHint
        const tLabel = toBankHint === 'bca' ? 'BCA' : toBankHint === 'mandiri' ? 'Mandiri' : toBankHint
        merchant = `Pindah ${fLabel} → ${tLabel}`
      } else {
        merchant = 'Pindah Antar Rekening'
      }
    } else if (recipientIsOwner && !senderIsOwner) {
      finalType = 'income'
      merchant = sender ? `Dari ${sender}` : 'Transfer Masuk'
    } else if (senderIsOwner && !recipientIsOwner) {
      finalType = 'expense'
      if (recipient) merchant = recipient
    }
  }

  const suggestedBucketCategory = suggestBucketCategory(`${merchant} ${normalized}`)

  const prefix =
    finalType === 'transfer'
      ? merchant
      : sourceApp !== 'Auto-Capture' && !merchant.toLowerCase().includes(sourceApp.toLowerCase())
        ? `${sourceApp} • ${merchant}`
        : merchant

  return {
    amount,
    type: finalType,
    merchant,
    sourceApp,
    fromBankHint,
    toBankHint,
    note: prefix.slice(0, 64),
    suggestedBucketCategory,
    confidence,
    rawSnippet: lines.slice(0, 4).join(' | ').slice(0, 140),
  }
}
