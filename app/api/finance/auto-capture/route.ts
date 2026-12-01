import crypto from 'node:crypto'
import { NextResponse } from 'next/server'
import { parseIndonesianFinanceText, matchBucketId, matchAccountId } from '@/lib/finance-parser'
import { supabaseRest } from '@/lib/push-dispatcher'
import {
  DEFAULT_FINANCE_ACCOUNTS,
  DEFAULT_FINANCE_VAULT,
  type FinanceLogItem,
  type FinanceVaultState,
} from '@/lib/supabase-sync'

const FINANCE_TOKEN_CATEGORY = '__system_finance_token__'
const FINANCE_TOKEN_PREFIX = '__fin_tok__:'
const FINANCE_VAULT_CATEGORY = '__system_finance_vault__'

interface TokenRecord {
  token: string
  userId: string
  username: string
  ownerNames: string[]
}

function getJakartaDateIso(now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now)
    const y = parts.find((p) => p.type === 'year')?.value || String(now.getFullYear())
    const m = parts.find((p) => p.type === 'month')?.value || String(now.getMonth() + 1).padStart(2, '0')
    const d = parts.find((p) => p.type === 'day')?.value || String(now.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

function formatRupiahShort(val: number): string {
  return 'Rp ' + Math.round(val).toLocaleString('id-ID')
}

async function resolveToken(token: string): Promise<TokenRecord | null> {
  const clean = token.trim()
  if (!clean || clean.length < 10) return null
  const rowId = `${FINANCE_TOKEN_PREFIX}${clean}`
  const res = await supabaseRest(
    `user_quests?id=eq.${encodeURIComponent(rowId)}&select=user_id,username,workout_exercises`
  )
  if (!res.ok) return null
  const rows = (await res.json()) as Array<{
    user_id?: string
    username?: string
    workout_exercises?: Array<{ ownerNames?: string[] }>
  }>
  if (!Array.isArray(rows) || !rows[0]?.user_id) return null
  const meta = Array.isArray(rows[0].workout_exercises) ? rows[0].workout_exercises[0] : undefined
  const ownerNames = Array.isArray(meta?.ownerNames) ? meta.ownerNames.filter((s) => typeof s === 'string') : []
  return {
    token: clean,
    userId: rows[0].user_id,
    username: rows[0].username || '',
    ownerNames,
  }
}

async function fetchUserTokenRecord(userId: string): Promise<{ token: string; ownerNames: string[] } | null> {
  const res = await supabaseRest(
    `user_quests?user_id=eq.${encodeURIComponent(userId)}&category=eq.${encodeURIComponent(FINANCE_TOKEN_CATEGORY)}&select=id,workout_exercises&limit=1`
  )
  if (!res.ok) return null
  const rows = (await res.json()) as Array<{
    id?: string
    workout_exercises?: Array<{ ownerNames?: string[] }>
  }>
  if (!Array.isArray(rows) || !rows[0]?.id) return null
  const meta = Array.isArray(rows[0].workout_exercises) ? rows[0].workout_exercises[0] : undefined
  return {
    token: rows[0].id.replace(FINANCE_TOKEN_PREFIX, ''),
    ownerNames: Array.isArray(meta?.ownerNames) ? meta.ownerNames.filter((s) => typeof s === 'string') : [],
  }
}

async function createOrRotateUserToken(
  userId: string,
  username: string,
  rotate: boolean,
  explicitOwnerNames?: string[]
): Promise<{ token: string; ownerNames: string[] }> {
  const existing = await fetchUserTokenRecord(userId)
  const preservedOwnerNames =
    explicitOwnerNames !== undefined ? explicitOwnerNames : existing?.ownerNames || []

  if (!rotate && existing && explicitOwnerNames === undefined) {
    return existing
  }

  const token = !rotate && existing ? existing.token : `sq_${crypto.randomBytes(12).toString('hex')}`
  if (rotate) {
    await supabaseRest(
      `user_quests?user_id=eq.${encodeURIComponent(userId)}&category=eq.${encodeURIComponent(FINANCE_TOKEN_CATEGORY)}`,
      { method: 'DELETE' }
    )
  }

  const rowId = `${FINANCE_TOKEN_PREFIX}${token}`
  const payload = {
    id: rowId,
    user_id: userId,
    username: username || '',
    title: 'iPhone Auto-Capture Token',
    category: FINANCE_TOKEN_CATEGORY,
    xp: 0,
    icon: '🔐',
    done: false,
    schedule: [],
    completed_dates: [],
    workout_exercises: [{ createdAt: Date.now(), ownerNames: preservedOwnerNames }],
    updated_at: new Date().toISOString(),
  }

  const res = await supabaseRest('user_quests', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Gagal menyimpan token ke cloud (${res.status}): ${errText}`)
  }
  return { token, ownerNames: preservedOwnerNames }
}

async function loadCloudVaultServer(userId: string): Promise<FinanceVaultState> {
  const docId = `__finance_vault__:${userId}`
  const res = await supabaseRest(
    `user_quests?id=eq.${encodeURIComponent(docId)}&select=workout_exercises,updated_at`
  )
  if (res.ok) {
    const rows = (await res.json()) as Array<{ workout_exercises?: unknown[]; updated_at?: string }>
    const rawArr = Array.isArray(rows?.[0]?.workout_exercises) ? rows[0].workout_exercises : []
    const payload = rawArr[0] as Partial<FinanceVaultState> | undefined
    if (payload && typeof payload === 'object') {
      return {
        monthlyIncome: typeof payload.monthlyIncome === 'number' ? payload.monthlyIncome : DEFAULT_FINANCE_VAULT.monthlyIncome,
        buckets: Array.isArray(payload.buckets) && payload.buckets.length > 0 ? payload.buckets : DEFAULT_FINANCE_VAULT.buckets,
        goals: Array.isArray(payload.goals) ? payload.goals : DEFAULT_FINANCE_VAULT.goals,
        accounts: Array.isArray(payload.accounts) && payload.accounts.length > 0 ? payload.accounts : DEFAULT_FINANCE_ACCOUNTS,
        logs: Array.isArray(payload.logs) ? payload.logs : [],
        updatedAt: typeof payload.updatedAt === 'number' ? payload.updatedAt : Date.parse(rows[0].updated_at || '') || 0,
      }
    }
  }
  return { ...DEFAULT_FINANCE_VAULT, logs: [], updatedAt: Date.now() }
}

async function saveCloudVaultServer(userId: string, username: string, vault: FinanceVaultState): Promise<void> {
  const payload = {
    id: `__finance_vault__:${userId}`,
    user_id: userId,
    username: username || '',
    title: 'Finance Vault',
    category: FINANCE_VAULT_CATEGORY,
    xp: 0,
    icon: '💰',
    done: false,
    schedule: [],
    completed_dates: [],
    workout_exercises: [vault],
    updated_at: new Date().toISOString(),
  }

  const res = await supabaseRest('user_quests', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Gagal menyimpan transaksi ke Finance Vault (${res.status}): ${errText}`)
  }
}

/**
 * GET /api/finance/auto-capture?userId=...&username=...
 * Returns or initializes the user's personal iPhone Shortcut capture token.
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const userId = (searchParams.get('userId') || '').trim()
    const username = (searchParams.get('username') || '').trim()
    const rotate = searchParams.get('rotate') === '1'

    if (!userId) {
      return NextResponse.json({ error: 'userId wajib diisi' }, { status: 400 })
    }

    const result = await createOrRotateUserToken(userId, username, rotate)
    return NextResponse.json({ ok: true, token: result.token, ownerNames: result.ownerNames })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal error'
    console.error('GET /api/finance/auto-capture error:', err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/**
 * PATCH /api/finance/auto-capture
 * Saves the user's account holder name(s) so incoming transfer screenshots (where Penerima === owner)
 * are automatically recognized as Income (+).
 */
export async function PATCH(request: Request) {
  try {
    const body = await request.json()
    const userId = String(body?.userId || '').trim()
    const username = String(body?.username || '').trim()
    const rawNames = Array.isArray(body?.ownerNames)
      ? body.ownerNames
      : String(body?.ownerNames || '')
          .split(',')
          .map((s: string) => s.trim())
    const ownerNames = rawNames
      .map((s: unknown) => String(s || '').trim())
      .filter((s: string) => s.length >= 3)
      .slice(0, 6)

    if (!userId) {
      return NextResponse.json({ ok: false, error: 'userId wajib diisi' }, { status: 400 })
    }

    const result = await createOrRotateUserToken(userId, username, false, ownerNames)
    return NextResponse.json({ ok: true, token: result.token, ownerNames: result.ownerNames })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal error'
    console.error('PATCH /api/finance/auto-capture error:', err)
    return NextResponse.json({ ok: false, error: msg }, { status: 500 })
  }
}

/**
 * POST /api/finance/auto-capture
 * Accepts OCR text from iPhone Back Tap Shortcut (or Email Automation),
 * parses Indonesian Rupiah receipt/QRIS/M-Banking text, and logs directly into Finance Vault.
 */
export async function POST(request: Request) {
  try {
    const contentType = request.headers.get('content-type') || ''
    let token = ''
    let rawText = ''
    let overrideType: 'expense' | 'income' | 'transfer' | undefined
    let overrideAmount: number | undefined
    let overrideNote: string | undefined
    let dryRun = false

    if (contentType.includes('application/json')) {
      const body = await request.json()
      token = String(body?.token || request.headers.get('x-capture-token') || '').trim()
      rawText = String(body?.text || body?.ocrText || body?.content || body?.message || '').trim()
      if (body?.type === 'expense' || body?.type === 'income' || body?.type === 'transfer') overrideType = body.type
      if (typeof body?.amount === 'number' && body.amount > 0) overrideAmount = Math.round(body.amount)
      if (typeof body?.note === 'string' && body.note.trim()) overrideNote = body.note.trim()
      dryRun = Boolean(body?.dryRun)
    } else {
      const formOrText = await request.text()
      token = String(request.headers.get('x-capture-token') || '').trim()
      rawText = formOrText.trim()
    }

    if (!token) {
      return NextResponse.json(
        { ok: false, error: 'Token tidak ditemukan. Salin token dari Finance Vault > iPhone Auto-Capture.' },
        { status: 401 }
      )
    }

    const tokenRec = await resolveToken(token)
    if (!tokenRec) {
      return NextResponse.json(
        { ok: false, error: 'Token tidak valid atau sudah di-reset. Salin token terbaru dari Solo Quest.' },
        { status: 401 }
      )
    }

    const ownerNamesForParse = [
      ...tokenRec.ownerNames,
      ...(tokenRec.username && tokenRec.username.length >= 4 ? [tokenRec.username] : []),
    ]
    const parsed = parseIndonesianFinanceText(rawText, { ownerNames: ownerNamesForParse })
    const finalAmount = overrideAmount || parsed?.amount || 0
    if (finalAmount <= 0) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Nominal Rp tidak terbaca dari teks layar. Pastikan nominal transaksi terlihat jelas saat ketuk belakang iPhone.',
          summary: 'Nominal Rp tidak terbaca. Coba ulangi saat struk terlihat jelas.',
        },
        { status: 422 }
      )
    }

    const finalType = overrideType || parsed?.type || 'expense'
    const finalNote = overrideNote || parsed?.note || 'Transaksi iPhone Auto-Capture'
    const suggestedCat = parsed?.suggestedBucketCategory || 'kebutuhan'

    const vault = await loadCloudVaultServer(tokenRec.userId)
    const vaultAccounts = vault.accounts && vault.accounts.length > 0 ? vault.accounts : DEFAULT_FINANCE_ACCOUNTS
    const accountId = matchAccountId(vaultAccounts, parsed?.fromBankHint || parsed?.sourceApp || '', rawText)
    let toAccountId: string | undefined
    if (finalType === 'transfer') {
      toAccountId = parsed?.toBankHint
        ? matchAccountId(vaultAccounts, parsed.toBankHint, parsed.toBankHint)
        : undefined
      if (!toAccountId || toAccountId === accountId) {
        const other = vaultAccounts.find((a) => a.id !== accountId)
        toAccountId = other?.id
      }
    }
    const matchedAccount = accountId ? vaultAccounts.find((a) => a.id === accountId) : undefined
    const matchedToAccount = toAccountId ? vaultAccounts.find((a) => a.id === toAccountId) : undefined
    const bucketId =
      finalType === 'expense'
        ? matchBucketId(vault.buckets, `${finalNote} ${rawText}`, suggestedCat)
        : undefined
    const matchedBucket = bucketId ? vault.buckets.find((b) => b.id === bucketId) : undefined

    const nowMs = Date.now()
    const dateIso = getJakartaDateIso(new Date(nowMs))

    // Idempotency guard: avoid duplicate log if user accidentally double-triggers within 90s
    const duplicate = vault.logs.find(
      (l) =>
        l.type === finalType &&
        l.amount === finalAmount &&
        l.note === finalNote &&
        Math.abs(nowMs - (l.createdAt || 0)) < 90_000
    )

    if (duplicate && !dryRun) {
      const sign = finalType === 'income' ? '+' : finalType === 'transfer' ? '' : '-'
      return NextResponse.json({
        ok: true,
        duplicate: true,
        log: duplicate,
        summary: `Sudah tercatat: ${sign}${formatRupiahShort(finalAmount)} • ${finalNote}`,
      })
    }

    const newLog: FinanceLogItem = {
      id: `auto-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
      type: finalType,
      amount: finalAmount,
      bucketId,
      accountId,
      toAccountId,
      note: finalNote,
      dateIso,
      createdAt: nowMs,
    }

    if (!dryRun) {
      const nextVault: FinanceVaultState = {
        ...vault,
        accounts: vaultAccounts,
        logs: [newLog, ...vault.logs].slice(0, 300),
        updatedAt: nowMs,
      }
      await saveCloudVaultServer(tokenRec.userId, tokenRec.username, nextVault)
    }

    const sign = finalType === 'income' ? '+' : finalType === 'transfer' ? '' : '-'
    const dirLabel =
      finalType === 'transfer'
        ? matchedAccount && matchedToAccount
          ? `[Pindah • ${matchedAccount.name} → ${matchedToAccount.name}]`
          : '[Pindah]'
        : finalType === 'income'
          ? matchedAccount
            ? `[Masuk • ${matchedAccount.name}]`
            : '[Masuk]'
          : matchedAccount
            ? `[Keluar • ${matchedAccount.name}]`
            : '[Keluar]'
    const bucketLabel = matchedBucket ? ` (${matchedBucket.name})` : ''
    const summary = `${dirLabel} ${sign}${formatRupiahShort(finalAmount)} • ${finalNote}${bucketLabel}`

    return NextResponse.json({
      ok: true,
      dryRun,
      parsed: {
        amount: finalAmount,
        type: finalType,
        note: finalNote,
        sourceApp: parsed?.sourceApp || 'Auto-Capture',
        bucketName: matchedBucket?.name || null,
        confidence: parsed?.confidence || 'medium',
      },
      log: newLog,
      summary,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal error'
    console.error('POST /api/finance/auto-capture error:', err)
    return NextResponse.json(
      { ok: false, error: msg, summary: `Gagal mencatat: ${msg}` },
      { status: 500 }
    )
  }
}
