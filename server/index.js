import express from 'express'
import cors from 'cors'
import multer from 'multer'
import nodemailer from 'nodemailer'
import { createProxyMiddleware } from 'http-proxy-middleware'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import 'dotenv/config'
import { netSaleAmount, refundedUnitsBySaleAndProduct } from '../src/utils/saleTotals.js'
import { deriveApprovalHash, randomSaltHex } from '../src/utils/managerApprovalHash.js'
import { accountDeletionError } from '../src/utils/accountDeletionGuard.js'
import { isSameHost } from '../src/utils/corsOrigin.js'
import { ACTIVITY_LOG_FIELDS, parseActivityLogRange } from '../src/utils/activityLogRange.js'
import { toPocketBaseDate } from '../src/utils/pocketBaseDate.js'
import { buildActivityLogsFilter } from '../src/admin-page/utils/activityLogsFilter.js'
import { getProductBarcodes, isCatalogActive, isSellable } from '../src/utils/productLifecycle.js'
import {
  authenticateAdminUser,
  authenticateAdminToken,
  authenticateCashierToken,
  authenticateRoleUser,
  pb,
  pbCollection,
  PB_URL,
} from './pocketbase.js'
import {
  activityLogPayload,
  cashierFormData,
  cashierPatchPayload,
  deriveStatus,
  isFractional,
  productPayload,
  productFormData,
  quantizeQty,
  toActivityLog,
  toCashier,
  toProduct,
  toUserAccount,
} from './formatters.js'

const app = express()
const PORT = Number(process.env.PORT || process.env.API_PORT || 3001)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(__dirname, '..', 'dist')
const INDEX_HTML = path.join(DIST_DIR, 'index.html')
const PB_PROXY_TARGET = process.env.POCKETBASE_PROXY_TARGET || PB_URL
const AUTO_BACKUP_ENABLED = String(process.env.AUTO_BACKUP_ENABLED || 'true').toLowerCase() !== 'false'
const AUTO_BACKUP_RETENTION = Math.max(1, Number(process.env.AUTO_BACKUP_RETENTION) || 7)
const AUTO_BACKUP_INTERVAL_MS = Math.max(60 * 60 * 1000, Number(process.env.AUTO_BACKUP_INTERVAL_MS) || 24 * 60 * 60 * 1000)
const allowedOrigins = (process.env.CLIENT_ORIGIN || 'http://localhost:1420,http://localhost:5133,http://localhost:5173,http://localhost:5174')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)
const ngrokHostPattern = /^https:\/\/[a-z0-9-]+\.ngrok-free\.dev$/i
const ngrokAppPattern = /^https:\/\/[a-z0-9-]+\.ngrok-free\.app$/i
const localNetworkHostPattern = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})$/i
const isVercelAdminPortal = Boolean(process.env.VERCEL || process.env.ADMIN_WEB_ONLY === 'true')
// S8: this used to default to permissive (allowed unless NODE_ENV was
// explicitly set to 'production') so any deployment that forgot to set
// NODE_ENV -- which none of this project's own npm scripts do -- silently
// ran with ngrok/local-network origins plus credentials accepted in
// production. Flipped to fail-closed: the loose rules (used by Local Coding
// Mode, LAN Team Testing Mode, and Remote Demo Mode -- see README.md) now
// require deliberately opting in.
const allowDevelopmentOrigins = String(process.env.ALLOW_DEV_CORS_ORIGINS || '').toLowerCase() === 'true' && !isVercelAdminPortal
const desktopOrigins = new Set(['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost'])

function parseOrigin(origin) {
  try {
    return origin ? new URL(origin) : null
  } catch {
    return null
  }
}

function requestHost(req) {
  return req.get('host') || ''
}

function isSameRequestOrigin(req, parsedOrigin) {
  return Boolean(parsedOrigin) && isSameHost(requestHost(req), parsedOrigin.host)
}

// Minimal in-memory sliding-window limiter for auth-adjacent endpoints
// (cashier login, barcode login, manager approval). Approval barcodes and
// staff passwords are short/guessable enough that an unthrottled endpoint is
// a brute-force target even once it requires plausible-looking input -- this
// is deliberately simple (single-process, resets on restart) rather than
// pulling in a dependency, since this server runs as one process.
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000
const RATE_LIMIT_MAX_ATTEMPTS = 8
const rateLimitAttempts = new Map()
const CASHIER_TOKEN_DURATION_SECONDS = 12 * 60 * 60

function rateLimitKey(req, bucket) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown'
  return `${bucket}:${ip}`
}

function checkRateLimit(req, res, bucket) {
  const key = rateLimitKey(req, bucket)
  const now = Date.now()
  const attempts = (rateLimitAttempts.get(key) || []).filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS)
  if (attempts.length >= RATE_LIMIT_MAX_ATTEMPTS) {
    res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' })
    return false
  }
  attempts.push(now)
  rateLimitAttempts.set(key, attempts)
  return true
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(new Error('Product image must be a JPEG, PNG, or WEBP file.'))
      return
    }
    cb(null, true)
  },
})

const supportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      cb(new Error('Support attachments must be JPEG, PNG, or WEBP images.'))
      return
    }
    cb(null, true)
  },
})

app.use(cors((req, callback) => {
  callback(null, {
    origin(origin, originCallback) {
      const parsedOrigin = parseOrigin(origin)
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        desktopOrigins.has(origin) ||
        isSameRequestOrigin(req, parsedOrigin) ||
        (allowDevelopmentOrigins && ngrokHostPattern.test(origin)) ||
        (allowDevelopmentOrigins && ngrokAppPattern.test(origin)) ||
        (allowDevelopmentOrigins && parsedOrigin && ['http:', 'https:'].includes(parsedOrigin.protocol) && localNetworkHostPattern.test(parsedOrigin.hostname))
      ) {
        originCallback(null, true)
        return
      }
      originCallback(new Error(`Origin ${origin} is not allowed by CORS.`))
    },
    credentials: true,
    exposedHeaders: ['Authorization', 'Location', 'X-PocketBase-Token'],
  })
}))

if (!isVercelAdminPortal) app.use('/api/pocketbase', createProxyMiddleware({
  target: PB_PROXY_TARGET,
  changeOrigin: true,
  pathRewrite: (path) => `/api${path}`,
  xfwd: true,
  on: {
    proxyReq(proxyReq) {
      proxyReq.setHeader('ngrok-skip-browser-warning', 'true')
    },
    proxyRes(proxyRes) {
      delete proxyRes.headers['x-frame-options']
    },
    error(err, _req, res) {
      console.error(`PocketBase proxy error: ${err.message}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
      }
      res.end(JSON.stringify({ error: `PocketBase proxy failed. Make sure PocketBase is reachable at ${PB_PROXY_TARGET}.` }))
    },
  },
}))

app.use(express.json())

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
}

app.post('/api/support/tickets', supportUpload.array('attachments', 5), asyncRoute(async (req, res) => {
  if (!checkRateLimit(req, res, 'support-ticket')) return

  const smtpHost = String(process.env.SMTP_HOST || '').trim()
  const smtpUser = String(process.env.SMTP_USER || '').trim()
  const smtpPass = String(process.env.SMTP_PASS || '').trim()
  const recipient = String(process.env.SUPPORT_EMAIL_TO || process.env.VITE_SUPPORT_EMAIL || smtpUser).trim()
  if (!smtpHost || !smtpUser || !smtpPass || !recipient) {
    return res.status(503).json({ error: 'Direct support email is not configured on the server.' })
  }

  const ticketId = String(req.body?.id || '').trim().slice(0, 80)
  const source = String(req.body?.source || 'POS System').trim().slice(0, 120)
  const reason = String(req.body?.reason || 'Other').trim().slice(0, 160)
  const description = String(req.body?.description || '').trim().slice(0, 10000)
  if (!ticketId || !description) return res.status(400).json({ error: 'Ticket ID and description are required.' })

  const totalAttachmentBytes = (req.files || []).reduce((sum, file) => sum + file.size, 0)
  if (totalAttachmentBytes > 3.5 * 1024 * 1024) {
    return res.status(413).json({ error: 'Combined support attachments must be 3.5 MB or smaller.' })
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true').toLowerCase() !== 'false',
    auth: { user: smtpUser, pass: smtpPass },
  })
  try {
    await transporter.sendMail({
      from: process.env.SUPPORT_EMAIL_FROM || `NEXA POS Support <${smtpUser}>`,
      to: recipient,
      replyTo: smtpUser,
      subject: `[${ticketId}] ${reason}`,
      text: `Ticket: ${ticketId}\nSource: ${source}\nReason: ${reason}\nCreated: ${new Date().toISOString()}\n\n${description}`,
      attachments: (req.files || []).map((file) => ({
        filename: file.originalname,
        content: file.buffer,
        contentType: file.mimetype,
      })),
    })
  } catch (error) {
    const isAuthError = error?.code === 'EAUTH' || /535[- ]5\.7\.8|username and password not accepted/i.test(error?.message || '')
    return res.status(502).json({
      error: isAuthError
        ? 'The support email service is not authenticated. Ask the system administrator to update the Gmail App Password on the server.'
        : 'The support email could not be sent right now. Please try again later.',
    })
  }
  return res.status(201).json({ id: ticketId, delivered: true })
}))

async function listRecords(collection, query = '') {
  const params = Object.fromEntries(new URLSearchParams(query.replace(/^\?/, '')))
  return (await pbCollection(collection)).getFullList({
    sort: params.sort,
    filter: params.filter,
    expand: params.expand,
  })
}

async function getOrCreateCategoryId(categoryName) {
  const name = String(categoryName || '').trim()
  if (!name) return ''

  const categories = await pbCollection('categories')
  const existing = await categories.getFirstListItem(
    pb.filter('name = {:name}', { name }),
  ).catch((error) => {
    if (error.status === 404) return null
    throw error
  })

  if (existing) return existing.id

  const created = await categories.create({ name })
  return created.id
}

async function getSalesByCashier() {
  const totals = new Map()
  const sales = await listRecords('sales', '?filter=status!="voided"&perPage=500')

  for (const sale of sales) {
    const cashierId = Array.isArray(sale.cashier_id) ? sale.cashier_id[0] : sale.cashier_id
    if (!cashierId) continue
    totals.set(cashierId, (totals.get(cashierId) || 0) + netSaleAmount(sale))
  }

  return totals
}

function gcashPaymentFromSale(sale) {
  let paymentMethod = sale.payment_method || ''
  let refNumber = sale.ref_number || ''
  let splitPayments = null

  if (String(refNumber).startsWith('split:')) {
    try {
      splitPayments = JSON.parse(String(refNumber).slice(6))
      paymentMethod = 'split'
      refNumber = ''
    } catch {
      paymentMethod = 'split'
    }
  }
  if (!paymentMethod && refNumber) paymentMethod = 'gcash'

  const totalAmount = Number(sale.total_amount) || 0
  const splitGcash = Number(splitPayments?.gcash) || 0
  const amount = paymentMethod === 'split' ? splitGcash : totalAmount
  if (paymentMethod !== 'gcash' && splitGcash <= 0) return null

  const cashier = Array.isArray(sale.expand?.cashier_id)
    ? sale.expand.cashier_id[0]
    : sale.expand?.cashier_id

  return {
    id: sale.id,
    transactionNo: sale.transaction_no || sale.id,
    createdAt: sale.created_at || sale.created,
    cashierName: cashier?.name || cashier?.email || String(sale.cashier_id || ''),
    customerName: sale.customer_name || '',
    paymentType: paymentMethod === 'split' ? 'Split' : 'GCash',
    amount,
    totalAmount,
    cashAmount: paymentMethod === 'split' ? Number(splitPayments?.cash) || 0 : 0,
    referenceNumber: paymentMethod === 'split' ? String(splitPayments?.gcashRef || '') : refNumber,
    status: sale.status || 'completed',
  }
}

function saleCashier(sale) {
  return Array.isArray(sale.expand?.cashier_id)
    ? sale.expand.cashier_id[0]
    : sale.expand?.cashier_id
}

function parseSalePayment(sale) {
  let paymentMethod = sale.payment_method || sale.paymentMethod || 'cash'
  let refNumber = sale.ref_number || sale.refNumber || ''
  let splitPayments = null

  if (String(refNumber).startsWith('split:')) {
    try {
      splitPayments = JSON.parse(String(refNumber).slice(6))
      paymentMethod = 'split'
      refNumber = ''
    } catch {
      paymentMethod = 'split'
    }
  }
  if ((!paymentMethod || paymentMethod === 'cash') && refNumber && !String(refNumber).startsWith('split:')) {
    paymentMethod = 'gcash'
  }
  if (!paymentMethod) paymentMethod = 'cash'

  return { paymentMethod, refNumber, splitPayments }
}

function saleItemQuantity(item) {
  return Number(item.quantity_sold ?? item.quantity ?? item.qty) || 0
}

function saleItemPrice(item, product) {
  return Number(item.price_at_sale ?? item.price ?? item.unit_price ?? product?.price) || 0
}

// Builds a PocketBase filter expression bounding a collection's created_at
// field to [from, to] (either end optional). A record with no created_at at
// all still matches -- created_at was backfilled onto this project's sales
// collection after some rows already existed, so treating "missing" as "no
// bound applies to this legacy row" avoids silently excluding it.
//
// includeMissing: false drops that allowance and gives a plain range the
// database can walk by its created_at index. The "or created_at is empty"
// clauses made it do roughly 2.6x the work per page on the production server,
// where no sale lacks a created_at (0 of 43,416 on 2026-12-15) and every code
// path that creates one sets it.
function buildCreatedAtRangeFilter(from, to, { includeMissing = true } = {}) {
  const parts = []
  if (from) {
    parts.push(includeMissing
      ? pb.filter('(created_at >= {:from} || created_at = "")', { from: toPocketBaseDate(from) })
      : pb.filter('created_at >= {:from}', { from: toPocketBaseDate(from) }))
  }
  if (to) {
    parts.push(includeMissing
      ? pb.filter('(created_at <= {:to} || created_at = "")', { to: toPocketBaseDate(to) })
      : pb.filter('created_at <= {:to}', { to: toPocketBaseDate(to) }))
  }
  return parts.join(' && ')
}

// The only fields receiptRecordFromSale reads. Without this list every line
// item came back with its whole product record (23 fields, including cost and
// margin) and every sale with the whole cashier record: about 3 to 4 times the
// bytes that cross the store's internet link, and that link is the slow part.
// Keep in step with receiptRecordFromSale / saleItemQuantity / saleItemPrice
// (tests/receipt-fields.test.js fails if they drift apart).
const RECEIPT_SALE_FIELDS = [
  'id', 'transaction_no', 'created_at', 'created', 'cashier_id', 'total_amount', 'status',
  'payment_method', 'ref_number', 'customer_name',
  'expand.cashier_id.name', 'expand.cashier_id.email',
].join(',')
const RECEIPT_ITEM_FIELDS = [
  'id', 'sale_id', 'product_id', 'barcode', 'matching_unit_barcode', 'base_quantity_sold',
  'quantity_sold', 'price_at_sale',
  'expand.product_id.name', 'expand.product_id.barcode', 'expand.product_id.category',
  'expand.product_id.category_name', 'expand.product_id.price',
].join(',')

// Batches an id-based OR-filter fetch into chunks small enough to stay well
// under PocketBase's filter-length limit, instead of joining every id into
// one giant OR filter. Confirmed live: 5,953 sale ids in one filter produced
// a ~184,000-character query string and PocketBase rejected it outright
// with a 400 -- exactly what broke the Dashboard ("Unable to load
// dashboard: Something went wrong") once this store's sales volume grew
// past a few days' worth. This preserves EXACT sale_id-join precision
// (unlike filtering the target collection by its own `created` timestamp,
// which would silently miss items from a sale that synced late after being
// made offline -- sale_items has no app-set created_at of its own, only
// PocketBase's insert-time `created`, which can lag the parent sale's real
// time by however long the device was offline). Chunks run with limited
// concurrency so a wide date range doesn't fire dozens of requests at once.
//
// chunkSize=80 was picked by directly bisecting against the live server:
// a 100-id filter (3,096 chars) succeeded, a 150-id filter (4,646 chars)
// was rejected with the same 400 -- the real limit sits well below what a
// naive "PocketBase's default max header/URL size is ~8KB" assumption would
// suggest (likely the Tailscale Funnel reverse proxy in front of it, not
// PocketBase itself). 80 leaves real margin under the confirmed-working 100.
async function fetchByIdChunks(collectionName, idField, ids, { expand, sort, fields, concurrency = 12, chunkSize = 80 } = {}) {
  if (!ids.length) return []
  const chunks = []
  for (let i = 0; i < ids.length; i += chunkSize) chunks.push(ids.slice(i, i + chunkSize))
  const collection = await pbCollection(collectionName)
  const results = []
  for (let i = 0; i < chunks.length; i += concurrency) {
    const batch = chunks.slice(i, i + concurrency)
    const batchResults = await Promise.all(batch.map((chunk) => {
      const filter = chunk.map((id) => pb.filter(`${idField} = {:id}`, { id })).join(' || ')
      return collection.getFullList({ filter, ...(expand ? { expand } : {}), ...(sort ? { sort } : {}), ...(fields ? { fields } : {}) })
    }))
    for (const items of batchResults) results.push(...items)
  }
  return results
}

// Groups sale_items records by their sale_id, handling the same
// one-element-array relation shape productRelationId/dashboardSaleSource
// already handle elsewhere in this file. Used to replace one PocketBase
// request per sale with a single batched fetch -- see /api/receipts, whose
// previous one-request-per-sale loop turned a fast query on PocketHost into
// thousands of round trips once PocketBase moved behind a much slower
// self-hosted/Tailscale-Funnel network path.
function groupSaleItemsBySaleId(items) {
  const grouped = new Map()
  for (const item of items) {
    const saleId = Array.isArray(item.sale_id) ? item.sale_id[0] : item.sale_id
    if (!saleId) continue
    if (!grouped.has(saleId)) grouped.set(saleId, [])
    grouped.get(saleId).push(item)
  }
  return grouped
}

function receiptRecordFromSale(sale, items) {
  const cashier = saleCashier(sale)
  const { paymentMethod, refNumber, splitPayments } = parseSalePayment(sale)
  const status = sale.status || 'completed'
  const createdAt = sale.created_at || sale.created

  return {
    id: sale.id,
    saleId: sale.id,
    transactionNo: sale.transaction_no || sale.id,
    receiptNo: sale.transaction_no || sale.id,
    createdAt,
    cashierId: productRelationId(sale.cashier_id) || '',
    cashierName: cashier?.name || cashier?.email || String(sale.cashier_id || ''),
    totalAmount: Number(sale.total_amount) || 0,
    subtotalAmount: Number(sale.total_amount) || 0,
    discountPercent: 0,
    discountAmount: 0,
    paymentMethod,
    refNumber,
    splitPayments,
    cashAmount: paymentMethod === 'cash' ? Number(sale.total_amount) || 0 : 0,
    gcashAmount: paymentMethod === 'gcash' ? Number(sale.total_amount) || 0 : 0,
    status: status === 'voided' ? 'Voided' : status === 'adjusted' ? 'Adjusted' : 'Completed',
    rawStatus: status,
    actionStatus: status === 'voided' ? 'Voided' : status === 'adjusted' ? 'Adjusted' : 'Reprint available',
    itemCount: items.length ? items.reduce((sum, item) => sum + saleItemQuantity(item), 0) : null,
    missingItems: items.length === 0,
    items: items.map((item) => {
      const product = Array.isArray(item.expand?.product_id)
        ? item.expand.product_id[0]
        : item.expand?.product_id
      const matchingUnitBarcode = item.matching_unit_barcode || ''
      const baseQuantity = Number(item.base_quantity_sold) || null
      return {
        productId: productRelationId(item.product_id) || item.id,
        id: item.id,
        name: product?.name || item.product_id || 'Product',
        barcode: item.barcode || product?.barcode || '',
        category: product?.category || product?.category_name || '',
        matchingUnitBarcode,
        baseQuantity,
        quantity: saleItemQuantity(item),
        price: saleItemPrice(item, product),
      }
    }),
  }
}

async function createLog(log) {
  try {
    await (await pbCollection('activity_logs')).create(activityLogPayload(log))
  } catch (error) {
    console.warn(`Could not write activity log: ${error.message}`)
  }
}

async function createStockMovement(payload) {
  try {
    await (await pbCollection('stock_movements')).create({
      product_id: payload.productId,
      movement_type: payload.movementType,
      quantity: Number(payload.quantity) || 0,
      previous_quantity: Number(payload.previousQuantity) || 0,
      new_quantity: Number(payload.newQuantity) || 0,
      reference_type: payload.referenceType || '',
      reference_id: payload.referenceId || '',
      notes: payload.notes || '',
      user_id: payload.userId || '',
      created_at: payload.createdAt || new Date().toISOString(),
    })
  } catch (error) {
    console.warn(`Could not write stock movement: ${error.message}`)
  }
}

async function authorizeManagerApproval({ code, email, password }) {
  const barcode = String(code || '').trim()
  if (barcode) {
    const authorization = await pbCollection('authorization_barcodes')
      .then((collection) => collection.getFirstListItem(
        pb.filter('code = {:code} && status = "active"', { code: barcode }),
        { expand: 'generated_by' },
      ))
      .catch((error) => {
        if (error.status === 404) return null
        throw error
      })

    if (authorization) {
      const generatedBy = Array.isArray(authorization.expand?.generated_by)
        ? authorization.expand.generated_by[0]
        : authorization.expand?.generated_by

      return {
        id: generatedBy?.id || '',
        name: generatedBy?.name || generatedBy?.email || 'Manager',
        email: generatedBy?.email || '',
        method: 'barcode',
      }
    }

    const legacyManager = await (await pbCollection('users')).getFirstListItem(
      pb.filter('void_barcode = {:code} && (role = "manager" || role = "admin" || role = "cashier") && status != "inactive"', { code: barcode }),
    ).catch((error) => {
      if (error.status === 404) return null
      throw error
    })

    if (legacyManager && legacyManagerBarcodeRecords([legacyManager]).length > 0) {
      return {
        id: legacyManager.id,
        name: legacyManager.name || legacyManager.email || 'Manager',
        email: legacyManager.email || '',
        method: 'barcode',
      }
    }
  }

  const managerEmail = String(email || '').trim()
  const managerPassword = String(password || '')
  if (managerEmail && managerPassword) {
    const manager = await authenticateRoleUser(managerEmail, managerPassword, 'manager')
      .catch(async () => {
        const cashierManager = await authenticateRoleUser(managerEmail, managerPassword, 'cashier')
        if (!String(cashierManager?.void_barcode || '').startsWith('92')) throw new Error('Only manager accounts can approve cashier overrides.')
        return cashierManager
      })
      .catch(() => authenticateAdminUser(managerEmail, managerPassword))
    return {
      id: manager.id,
      name: manager.name || manager.email || 'Manager',
      email: manager.email || '',
      method: 'password',
    }
  }

  const error = new Error('Manager approval requires a valid barcode or manager email and password.')
  error.status = 400
  throw error
}

function productRecordPayload(body = {}, categoryId, file) {
  return file ? productFormData(body, categoryId, file) : productPayload(body, categoryId)
}

function productRequestBody(req) {
  return req.body || {}
}

async function nextTransactionNumber() {
  const { year, month, day } = phDateParts(new Date())
  const datePrefix = [year, String(month + 1).padStart(2, '0'), String(day).padStart(2, '0')].join('')

  const sales = await pbCollection('sales')
  const records = await sales.getFullList({
    filter: pb.filter('transaction_no ~ {:prefix}', { prefix: datePrefix }),
    fields: 'transaction_no',
  }).catch((error) => {
    if (error.status === 400) {
      const setupError = new Error('PocketBase is missing the sales.transaction_no field. Import pocketbase/pb_schema.json before completing cashier transactions.')
      setupError.status = 500
      throw setupError
    }
    throw error
  })
  const maxSequence = records.reduce((max, record) => {
    const value = String(record.transaction_no || '')
    if (!value.startsWith(datePrefix)) return max

    const sequence = Number(value.slice(datePrefix.length))
    return Number.isFinite(sequence) ? Math.max(max, sequence) : max
  }, 0)
  const nextSequence = String(maxSequence + 1).padStart(4, '0')

  return `${datePrefix}${nextSequence}`
}

async function nextAuthorizationBarcode() {
  const authorizationBarcodes = await pbCollection('authorization_barcodes').catch((error) => {
    if (error.status === 404) {
      const setupError = new Error('PocketBase is missing the authorization_barcodes collection. Import pocketbase/pb_schema.json before generating authorization barcodes.')
      setupError.status = 500
      throw setupError
    }
    throw error
  })

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const barcode = `90${String(Date.now()).slice(-10)}${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`
    const existing = await authorizationBarcodes.getFirstListItem(
      pb.filter('code = {:barcode}', { barcode }),
      { fields: 'id' },
    ).catch((error) => {
      if (error.status === 404) return null
      throw error
    })
    if (!existing) return barcode
  }

  const error = new Error('Could not generate a unique authorization barcode. Please try again.')
  error.status = 409
  throw error
}

async function nextProductBarcode() {
  const products = await pbCollection('products')
  const labels = await pbCollection('product_barcode_labels').catch(() => null)
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const barcode = `29${String(Date.now()).slice(-10)}${Math.floor(Math.random() * 10)}`
    const existingProduct = await products.getFirstListItem(
      pb.filter('barcode = {:barcode}', { barcode }),
      { fields: 'id' },
    ).catch((error) => {
      if (error.status === 404) return null
      throw error
    })
    const existingLabel = existingProduct || !labels ? null : await labels.getFirstListItem(
      pb.filter('code = {:barcode}', { barcode }),
      { fields: 'id' },
    ).catch((error) => {
      if (error.status === 404) return null
      throw error
    })
    if (!existingProduct && !existingLabel) return barcode
  }

  const error = new Error('Could not generate a unique product barcode. Please try again.')
  error.status = 409
  throw error
}

function saleDate(sale) {
  return new Date(sale.created_at || sale.created)
}

// The shop operates in the Philippines (UTC+8), but this server is deployed
// as a Vercel serverless function (see vercel.json), which runs in UTC by
// default. `new Date(`${dateStr}T00:00:00`)` -- with no timezone suffix --
// resolves to midnight in whatever timezone the Node process itself runs in,
// not the shop's. On a UTC host that silently shifts every "day" boundary 8
// hours later than the shop's actual midnight, moving each morning's
// transactions into the *previous* day's report. Anchoring the parse to an
// explicit +08:00 offset makes the boundary correct regardless of host TZ.
function phDateStringToUtcMillis(dateStr, endOfDay = false) {
  const trimmed = String(dateStr || '').trim()
  if (!trimmed) return null
  const suffix = endOfDay ? 'T23:59:59.999+08:00' : 'T00:00:00.000+08:00'
  return new Date(`${trimmed}${suffix}`).getTime()
}

const PH_UTC_OFFSET_MS = 8 * 60 * 60 * 1000

// Reads year/month(0-based)/day/hour/day-of-week as seen in Philippines
// local time for the instant `date` represents, independent of the host
// process's own timezone. Every calendar-boundary computation below (today,
// this week, this month, this year, and the dashboard's trend-chart
// bucketing) must go through this rather than Date's local getters
// (getFullYear/getMonth/getDate/getHours/getDay/setHours/toLocaleString
// without an explicit timeZone) -- those reflect the HOST's timezone, which
// is correct on the shop's own PH-timezone PC (the Tauri desktop admin) but
// wrong on this app's Vercel deployment (UTC by default, see vercel.json).
function phDateParts(date) {
  const shifted = new Date(date.getTime() + PH_UTC_OFFSET_MS)
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    dow: shifted.getUTCDay(),
  }
}

// The UTC instant of Philippines-local midnight for the given PH calendar
// date parts. Date.UTC normalizes out-of-range month/day values correctly
// (e.g. day 0 or a negative day rolls back into the previous month), so
// callers can freely do calendar arithmetic like `day - 1` or `month - 90`.
function phMidnight(year, month, day) {
  return new Date(Date.UTC(year, month, day) - PH_UTC_OFFSET_MS)
}

function dateKey(date) {
  const { year, month, day } = phDateParts(date)
  return [year, String(month + 1).padStart(2, '0'), String(day).padStart(2, '0')].join('-')
}

function productRelationId(value) {
  return Array.isArray(value) ? value[0] : value
}

function numberFieldValue(value) {
  const number = Number(value)
  return String(Number.isFinite(number) ? Math.max(0, quantizeQty(number)) : 0)
}

function parseSellingUnits(value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

async function findProductByScanBarcode(barcode) {
  const normalizedBarcode = String(barcode || '').trim()
  if (!normalizedBarcode) return null

  const records = await (await pbCollection('products')).getFullList({
    fields: 'id,barcode,name,quantity,selling_units,sellingUnits,lifecycle_status',
  }).catch(() => [])

  // An archived/deleted/inactive product must never be scannable at
  // checkout -- it stays in PocketBase (for historical sales/reports) but is
  // no longer part of the sellable catalog. isCatalogActive is deliberately
  // NOT used here: it's the stats-oriented check that keeps 'inactive'
  // products counted for reporting, not a "can this be sold" gate -- see
  // isSellable's own comment. The desktop cashier already enforces the
  // stricter sellability rule via its own local catalog filtering; this
  // web-mode route had no equivalent check at all.
  return records.filter(isSellable).find((record) => {
    if (String(record.barcode || '').trim() === normalizedBarcode) return true
    return parseSellingUnits(record.selling_units ?? record.sellingUnits)
      .some((unit) => String(unit?.barcode || '').trim() === normalizedBarcode)
  }) || null
}

function isCriticalStock(product) {
  const status = deriveStatus(product)
  return status === 'critical' || status === 'out-of-stock'
}

function productNameKey(value) {
  return String(value || '').trim().toLowerCase()
}

function expandedSaleItemProduct(item) {
  return Array.isArray(item.expand?.product_id)
    ? item.expand.product_id[0]
    : item.expand?.product_id
}

function buildProductLookup(products = []) {
  return {
    byId: new Map(products.map((product) => [String(product.id), product])),
    byBarcode: new Map(products.map((product) => [String(product.barcode || '').trim(), product]).filter(([barcode]) => barcode)),
    byName: new Map(products.map((product) => [productNameKey(product.name), product]).filter(([name]) => name)),
  }
}

function resolveSaleItemProduct(item, lookup) {
  const productId = productRelationId(item.product_id ?? item.productId)
  const expandedProduct = expandedSaleItemProduct(item)
  const barcode = String(item.barcode || expandedProduct?.barcode || '').trim()
  const name = productNameKey(item.name || expandedProduct?.name)

  return lookup.byId.get(String(productId || ''))
    || lookup.byBarcode.get(barcode)
    || lookup.byName.get(name)
    || null
}

// Groups raw (unnetted) sale_items by (saleId, productId), carrying enough
// metadata (display name/category, most recent sale date) for downstream
// consumers (dashboard's per-product breakdown, FSN's per-product metrics)
// without duplicating the grouping loop in both places.
function saleItemsBySaleAndProduct(saleItems, completedSaleIds, salesById, productLookup) {
  const grouped = new Map()
  for (const item of saleItems) {
    const saleId = productRelationId(item.sale_id)
    if (!completedSaleIds.has(saleId)) continue
    const sale = salesById.get(saleId)
    if (!sale) continue
    const product = resolveSaleItemProduct(item, productLookup)
    const productId = product?.id || productRelationId(item.product_id)
    if (!productId) continue

    const key = `${saleId}:${productId}`
    const existing = grouped.get(key) || {
      productId,
      product,
      soldAt: saleDate(sale),
      quantity: 0,
    }
    existing.quantity += Number(item.quantity_sold) || 0
    grouped.set(key, existing)
  }
  return grouped
}

function buildSalesMetrics(products, sales, saleItems, adjustments = [], now = new Date()) {
  const salesById = new Map(sales.map((sale) => [sale.id, sale]))
  const completedSales = sales.filter((sale) => (sale.status || 'completed') !== 'voided')
  const completedSaleIds = new Set(completedSales.map((sale) => sale.id))
  const ninetyDaysAgo = new Date(now)
  ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90)
  const productLookup = buildProductLookup(products)
  const refundedUnits = refundedUnitsBySaleAndProduct(adjustments)
  const grouped = saleItemsBySaleAndProduct(saleItems, completedSaleIds, salesById, productLookup)

  const metricsByProduct = new Map(products.map((product) => [product.id, {
    units90: 0,
    totalUnits: 0,
    lastSoldAt: null,
  }]))

  for (const [key, { productId, soldAt, quantity }] of grouped) {
    const netQuantity = Math.max(0, quantity - (refundedUnits.get(key) || 0))
    const metric = metricsByProduct.get(productId) || { units90: 0, totalUnits: 0, lastSoldAt: null }
    metric.totalUnits += netQuantity
    if (soldAt >= ninetyDaysAgo) metric.units90 += netQuantity
    if (netQuantity > 0 && (!metric.lastSoldAt || soldAt > metric.lastSoldAt)) metric.lastSoldAt = soldAt
    metricsByProduct.set(productId, metric)
  }

  return metricsByProduct
}

function classifyFsnProduct(product, metric, now = new Date()) {
  const lastSoldAt = metric?.lastSoldAt || null
  const daysSinceLastSale = lastSoldAt
    ? Math.floor((now - lastSoldAt) / (1000 * 60 * 60 * 24))
    : null
  const units90 = Number(metric?.units90) || 0
  const averageMonthlyUnits = units90 / 3

  if (units90 >= 15 || (units90 >= 6 && daysSinceLastSale !== null && daysSinceLastSale <= 30)) {
    return {
      ...product,
      fsn: 'Fast-moving',
      fsnReason: `${units90} unit(s) sold in the last 90 days`,
      units90,
      averageMonthlyUnits,
      lastSoldAt,
      daysSinceLastSale,
    }
  }

  if (units90 > 0 && daysSinceLastSale !== null && daysSinceLastSale <= 90) {
    return {
      ...product,
      fsn: 'Slow-moving',
      fsnReason: `${units90} unit(s) sold in the last 90 days`,
      units90,
      averageMonthlyUnits,
      lastSoldAt,
      daysSinceLastSale,
    }
  }

  return {
    ...product,
    fsn: 'Non-moving',
    fsnReason: lastSoldAt ? `No sales in the last ${daysSinceLastSale} days` : 'No recorded sales yet',
    units90,
    averageMonthlyUnits,
    lastSoldAt,
    daysSinceLastSale,
  }
}

// Every label below passes `timeZone: 'Asia/Manila'` explicitly so the
// displayed month/day name also matches the PH calendar date the key
// represents, regardless of host TZ -- toLocaleString without that option
// would format using the host's local time even though `date` is already a
// deliberately-computed PH-midnight instant.
const PH_LOCALE_TZ = 'Asia/Manila'

function lastMonths(count, now = new Date()) {
  const { year, month } = phDateParts(now)
  return Array.from({ length: count }, (_, index) => {
    const totalMonth = month - (count - 1 - index)
    const y = year + Math.floor(totalMonth / 12)
    const m = ((totalMonth % 12) + 12) % 12
    const date = phMidnight(y, m, 1)
    return {
      key: `${y}-${String(m + 1).padStart(2, '0')}`,
      label: date.toLocaleString('en-US', { month: 'short', timeZone: PH_LOCALE_TZ }),
      value: 0,
    }
  })
}

function lastDays(count, now = new Date()) {
  const { year, month, day } = phDateParts(now)
  return Array.from({ length: count }, (_, index) => {
    const date = phMidnight(year, month, day - (count - 1 - index))
    return {
      key: dateKey(date),
      label: date.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: PH_LOCALE_TZ }),
      value: 0,
    }
  })
}

function weekStart(date) {
  const { year, month, day, dow } = phDateParts(date)
  return phMidnight(year, month, day - dow)
}

function weekKey(date) {
  return dateKey(weekStart(date))
}

function lastWeeks(count, now = new Date()) {
  const currentWeek = weekStart(now)
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(currentWeek.getTime() - (7 * (count - 1 - index)) * 24 * 60 * 60 * 1000)
    return {
      key: dateKey(date),
      label: date.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: PH_LOCALE_TZ }),
      value: 0,
    }
  })
}

function lastYears(count, now = new Date()) {
  const { year } = phDateParts(now)
  return Array.from({ length: count }, (_, index) => {
    const y = year - (count - 1 - index)
    return {
      key: String(y),
      label: String(y),
      value: 0,
    }
  })
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pb.health.check()
  res.json({ ok: true })
}))

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim()
  const password = String(req.body?.password || '')

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' })
  }

  const user = await authenticateAdminUser(email, password)
  await createLog({ userId: user.id, action: 'Login', detail: 'Signed in to admin dashboard' })
  const { token, ...safeUser } = user
  res.json({ ok: true, user: safeUser, token })
}))

// The remote admin portal (Vercel) is documented as admin-only --
// ring-sale/sync/history/offline cashier operations were never meant to run
// against it (VERCEL_DEPLOYMENT.md), and stay blocked here. But barcode
// login and manager-approval verification (S1) must be answered by a server
// holding its own PocketBase superuser credentials, since a cashier's own
// PocketBase token can no longer read the authorization_barcodes/users
// collections directly -- that direct read was exactly the leak S1 closed.
// In this deployment's actual topology, the desktop cashier app has no
// other reachable server: it talks to PocketBase directly for everything
// else, and there is no separately hosted Express instance. So these three
// specific, already rate-limited (S3), already minimal-response endpoints
// stay reachable here even in admin-only mode -- everything else under
// /cashier/* remains blocked, unchanged. /manager-approval-hashes is the
// same story for offline-capable manager approval: it hands out only
// salted one-way hashes (never the real barcode), so exposing it here
// carries the same reasoning as the other three.
const cashierVercelAllowlist = new Set(['/auth/barcode', '/auth/renew', '/authorize-void', '/quick-login-accounts', '/manager-approval-hashes'])
app.use('/api/cashier', (req, res, next) => {
  if (!isVercelAdminPortal || cashierVercelAllowlist.has(req.path)) {
    next()
    return
  }
  res.status(404).json({ error: 'Cashier services are not available in the remote admin portal.' })
})

app.post('/api/cashier/auth/login', asyncRoute(async (req, res) => {
  if (!checkRateLimit(req, res, 'cashier-login')) return

  const email = String(req.body?.email || '').trim()
  const password = String(req.body?.password || '')

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' })
  }

  const user = await authenticateRoleUser(email, password, 'cashier')
  await createLog({ userId: user.id, action: 'Login', detail: 'Signed in to cashier POS' })
  res.json({ ok: true, user })
}))

app.post('/api/cashier/auth/barcode', asyncRoute(async (req, res) => {
  if (!checkRateLimit(req, res, 'cashier-login')) return

  const barcode = String(req.body?.barcode || '').trim()

  if (!barcode) {
    return res.status(400).json({ error: 'Cashier barcode is required.' })
  }
  const usersCollection = await pbCollection('users')
  const user = await usersCollection.getFirstListItem(
    pb.filter('void_barcode = {:barcode} && role = "cashier" && status != "inactive"', { barcode }),
    { requestKey: null },
  ).catch((error) => {
    // A genuine 404 ("no matching user") is the only failure that actually
    // means "this barcode doesn't exist." Swallowing every other error here
    // (a PocketBase timeout, an outage, a network blip) into the same 401
    // used to be indistinguishable from a truly invalid barcode -- the
    // client's offline-login fallback (see canUseOfflineLoginFallback in
    // cashier-pos/services/desktopApi.js) treats a 401 from this endpoint as
    // an authoritative "verified, not found," so it skipped the cached
    // quick-login account entirely instead of falling back to it. Letting a
    // non-404 error propagate here surfaces as a 500, which the client does
    // treat as offline-permissible.
    if (error?.status === 404) return null
    throw error
  })

  if (!user) {
    return res.status(401).json({ error: 'Invalid cashier barcode.' })
  }

  // Mint a real session token for this account (superuser-authenticated
  // impersonation) so the barcode-logged-in terminal can authenticate its
  // subsequent /api/cashier/* calls -- without this, barcode login left the
  // client with no token at all.
  const impersonated = await usersCollection.impersonate(user.id, CASHIER_TOKEN_DURATION_SECONDS)
  await createLog({ userId: user.id, action: 'Login', detail: 'Signed in to cashier POS using barcode' })
  res.json({ ok: true, user: { ...user, token: impersonated.authStore.token } })
}))

const publicAdminPaths = new Set([
  '/health',
  '/auth/login',
])
// The cashier terminal shows an account-switcher screen before anyone is
// logged in, which needs this list; every other /cashier/* route requires a
// staff bearer token (see authenticateCashierToken below). Login itself
// (/cashier/auth/login, /cashier/auth/barcode) is registered earlier in this
// file, so it never reaches this middleware at all.
const publicCashierPaths = new Set([
  '/cashier/quick-login-accounts',
])

app.use('/api', asyncRoute(async (req, res, next) => {
  if (publicAdminPaths.has(req.path) || publicCashierPaths.has(req.path)) {
    next()
    return
  }

  const authorization = String(req.headers.authorization || '')
  const token = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : ''

  if (req.path.startsWith('/cashier/')) {
    req.cashierUser = await authenticateCashierToken(token)
    res.setHeader('Cache-Control', 'private, no-store')
    next()
    return
  }

  req.adminUser = await authenticateAdminToken(token)
  res.setHeader('Cache-Control', 'private, no-store')
  next()
}))

// Barcode login's impersonated session is NOT refreshable: PocketBase's
// authRefresh hands back the very same token with no extra time, so every
// barcode login used to die CASHIER_TOKEN_DURATION_SECONDS after sign-in --
// mid-shift in a store that is open 24 hours -- leaving the terminal on
// "Login required" with its sales queued and not uploading. The terminal
// calls this while its current session is still valid (the middleware above
// has already verified the token, and authRefresh re-read the account, so a
// deactivated cashier is refused here) to get a fresh one.
app.post('/api/cashier/auth/renew', asyncRoute(async (req, res) => {
  if (req.cashierUser?.role !== 'cashier') {
    return res.status(403).json({ error: 'Only cashier sessions can be renewed here.' })
  }
  const usersCollection = await pbCollection('users')
  const user = await usersCollection.getOne(req.cashierUser.id, { requestKey: null })
  if (user.role !== 'cashier' || user.status === 'inactive') {
    return res.status(403).json({ error: 'This account is inactive.' })
  }
  const impersonated = await usersCollection.impersonate(user.id, CASHIER_TOKEN_DURATION_SECONDS)
  res.json({ ok: true, user: { ...user, token: impersonated.authStore.token } })
}))

app.get('/api/products', asyncRoute(async (_req, res) => {
  const records = await listRecords('products', '?sort=name&expand=category&perPage=500')
  res.json(records.map(toProduct))
}))

// Per-item stock ledger: every stock_movements row already carries its own
// previous_quantity/new_quantity, so this is a straight paginated read, not
// a running-balance computation -- see stock_movements' schema comment in
// pocketbase/pb_schema.json. Requested by the client to trace a physical
// vs. system count mismatch on a specific product; Transaction Logs' product
// filter only surfaces whole receipts containing the item, not an isolated
// in/out trail for it.
app.get('/api/products/:id/stock-movements', asyncRoute(async (req, res) => {
  const productId = String(req.params.id || '').trim()
  if (!productId) return res.status(400).json({ error: 'Product id is required.' })

  const page = Math.max(1, Number(req.query?.page) || 1)
  const perPage = Math.min(100, Math.max(1, Number(req.query?.perPage) || 50))

  const collection = await pbCollection('stock_movements')
  const result = await collection.getList(page, perPage, {
    filter: pb.filter('product_id = {:productId}', { productId }),
    sort: '-created_at,-created',
    expand: 'user_id',
  })

  res.json({
    page: result.page,
    perPage: result.perPage,
    totalItems: result.totalItems,
    totalPages: result.totalPages,
    movements: result.items.map((movement) => {
      const actor = Array.isArray(movement.expand?.user_id) ? movement.expand.user_id[0] : movement.expand?.user_id
      return {
        id: movement.id,
        type: movement.movement_type || '',
        quantity: Number(movement.quantity) || 0,
        previousQuantity: Number(movement.previous_quantity) || 0,
        newQuantity: Number(movement.new_quantity) || 0,
        referenceType: movement.reference_type || '',
        referenceId: movement.reference_id || '',
        notes: movement.notes || '',
        userName: actor?.name || actor?.email || '',
        createdAt: movement.created_at || movement.created || '',
      }
    }),
  })
}))

app.get('/api/categories', asyncRoute(async (_req, res) => {
  const records = await listRecords('categories', '?sort=name&perPage=500')
  res.json(records.map((record) => ({
    id: record.id,
    name: record.name || '',
    updated: record.updated || record.created || '',
  })))
}))

app.post('/api/categories', asyncRoute(async (req, res) => {
  const name = String(req.body?.name || '').trim()
  if (!name) return res.status(400).json({ error: 'Category name is required.' })

  const id = await getOrCreateCategoryId(name)
  const record = await (await pbCollection('categories')).getOne(id)
  await createLog({ action: 'Settings', detail: `Created category "${record.name}"` })
  res.status(201).json({
    id: record.id,
    name: record.name || name,
    updated: record.updated || record.created || '',
  })
}))

app.get('/api/cashier/products', asyncRoute(async (_req, res) => {
  const records = await listRecords('products', '?sort=name&expand=category&perPage=500')
  // isSellable, not isCatalogActive -- a product an admin marked "Inactive"
  // must not appear in the cashier's own product list either, matching the
  // desktop cashier's behavior.
  res.json(records.filter(isSellable).map(toProduct))
}))

app.get('/api/cashier/products/barcode/:barcode', asyncRoute(async (req, res) => {
  const barcode = String(req.params.barcode || '').trim()
  if (!barcode) return res.status(400).json({ error: 'Barcode is required.' })

  const matched = await findProductByScanBarcode(barcode)
  if (!matched) return res.status(404).json({ error: `No product found for barcode "${barcode}".` })

  const record = await (await pbCollection('products')).getOne(matched.id, { expand: 'category' })
  const product = toProduct(record)
  const matchingUnit = parseSellingUnits(record.selling_units ?? record.sellingUnits)
    .find((unit) => String(unit?.barcode || '').trim() === barcode)
  if (matchingUnit) {
    product.barcode = barcode
    product.unit = String(matchingUnit.unit || product.unit).trim() || product.unit
    product.price = Number(matchingUnit.price) || product.price
    product.conversion = Number(matchingUnit.conversion) > 0 ? Number(matchingUnit.conversion) : 1
    product.matchingUnit = {
      barcode: barcode,
      unit: product.unit,
      conversion: product.conversion,
      price: product.price,
    }
  } else {
    product.conversion = 1
  }

  if (product.qty <= 0) return res.status(409).json({ error: `"${product.name}" is out of stock.` })
  res.json(product)
}))

app.post('/api/cashier/authorize-void', asyncRoute(async (req, res) => {
  if (!checkRateLimit(req, res, 'authorize-void')) return

  const approver = await authorizeManagerApproval({
    code: req.body?.code,
    email: req.body?.email,
    password: req.body?.password,
  })
  res.json({ ok: true, approver })
}))

// Same eligibility rule authorizeManagerApproval's legacyManager branch
// uses -- kept as one function so the online verify and the offline-hash
// list below can never silently diverge on who counts as a manager.
function legacyManagerBarcodeRecords(users = []) {
  return users.filter((record) => {
    const barcode = String(record.void_barcode || '').trim()
    if (!barcode) return false
    return record.role !== 'cashier' || barcode.startsWith('92')
  })
}

// Offline manager approval (reversing S1's original online-only decision,
// per client request -- see POS_AUDIT_REGISTER.md). The real barcode/code
// must never be cached on a terminal in reversible form; instead this hands
// out a freshly salted, one-way PBKDF2 hash of each currently active
// approval credential. A cashier terminal caches these while online and,
// when offline, hashes a scanned/typed value locally and compares -- see
// src/utils/managerApprovalHash.js, shared by both sides. A fresh random
// salt is minted on every call; nothing here is persisted server-side, so
// there is no stored hash to leak either.
app.get('/api/cashier/manager-approval-hashes', asyncRoute(async (req, res) => {
  if (!checkRateLimit(req, res, 'manager-approval-hashes')) return

  const usersCollection = await pbCollection('users')
  const eligibleUsers = await usersCollection.getFullList({
    filter: '(role = "manager" || role = "admin" || role = "cashier") && status != "inactive"',
  })
  const legacyManagers = legacyManagerBarcodeRecords(eligibleUsers)

  const authBarcodesCollection = await pbCollection('authorization_barcodes')
  const activeAuthBarcodes = await authBarcodesCollection.getFullList({
    filter: 'status = "active"',
    expand: 'generated_by',
  }).catch(() => [])

  const entries = []
  for (const manager of legacyManagers) {
    const salt = randomSaltHex()
    const hash = await deriveApprovalHash(manager.void_barcode, salt)
    entries.push({ approverId: manager.id, approverName: manager.name || manager.email || 'Manager', salt, hash })
  }
  for (const authBarcode of activeAuthBarcodes) {
    const code = String(authBarcode.code || '').trim()
    if (!code) continue
    const generatedBy = Array.isArray(authBarcode.expand?.generated_by)
      ? authBarcode.expand.generated_by[0]
      : authBarcode.expand?.generated_by
    const salt = randomSaltHex()
    const hash = await deriveApprovalHash(code, salt)
    entries.push({
      approverId: generatedBy?.id || '',
      approverName: generatedBy?.name || generatedBy?.email || 'Manager',
      salt,
      hash,
    })
  }

  res.json({ ok: true, entries, generatedAt: new Date().toISOString() })
}))

app.post('/api/cashier/activity-log', asyncRoute(async (req, res) => {
  const cashierId = String(req.body?.cashierId || '').trim()
  const action = String(req.body?.action || '').trim()
  const detail = String(req.body?.detail || '').trim()

  if (!cashierId) return res.status(400).json({ error: 'Cashier is required.' })
  if (!action || !detail) return res.status(400).json({ error: 'Action and detail are required.' })

  await createLog({
    userId: cashierId,
    action,
    detail,
  })
  res.status(201).json({ ok: true })
}))

app.get('/api/cashier/sales', asyncRoute(async (req, res) => {
  const cashierId = String(req.query?.cashierId || '').trim()
  const search = String(req.query?.q || '').trim().toLowerCase()

  const { year: todayYear, month: todayMonth, day: todayDay } = phDateParts(new Date())
  const todayStart = phMidnight(todayYear, todayMonth, todayDay)

  const sales = await (await pbCollection('sales')).getFullList({
    sort: '-created_at,-created',
    filter: cashierId ? pb.filter('cashier_id = {:cashierId}', { cashierId }) : '',
    expand: 'cashier_id',
  })

  const todaysSales = sales
    .filter((sale) => new Date(sale.created_at || sale.created) >= todayStart)
    .filter((sale) => {
      if (!search) return true
      return String(sale.transaction_no || sale.id).toLowerCase().includes(search)
    })
    .slice(0, 50)

  const saleItems = await pbCollection('sale_items')
  const history = []

  for (const sale of todaysSales) {
    let paymentMethod = sale.payment_method || ''
    let refNumber = sale.ref_number || ''
    let splitPayments = null
    if (String(refNumber).startsWith('split:')) {
      try {
        splitPayments = JSON.parse(String(refNumber).slice(6))
        paymentMethod = 'split'
        refNumber = ''
      } catch {
        paymentMethod = 'split'
      }
    }

    const items = await saleItems.getFullList({
      sort: 'created',
      filter: pb.filter('sale_id = {:saleId}', { saleId: sale.id }),
      expand: 'product_id',
    })

    history.push({
      id: sale.id,
      transactionNo: sale.transaction_no || sale.id,
      totalAmount: Number(sale.total_amount) || 0,
      subtotalAmount: Number(sale.total_amount) || 0,
      discountPercent: 0,
      discountAmount: 0,
      paymentMethod,
      refNumber,
      splitPayments,
      gcashAmount: paymentMethod === 'gcash' ? Number(sale.total_amount) || 0 : '',
      status: sale.status || 'completed',
      createdAt: sale.created_at || sale.created,
      cashierName: (Array.isArray(sale.expand?.cashier_id) ? sale.expand.cashier_id[0] : sale.expand?.cashier_id)?.name
        || (Array.isArray(sale.expand?.cashier_id) ? sale.expand.cashier_id[0] : sale.expand?.cashier_id)?.email
        || String(sale.cashier_id || ''),
      itemCount: items.reduce((sum, item) => sum + (Number(item.quantity_sold) || 0), 0),
      items: items.map((item) => {
        const product = Array.isArray(item.expand?.product_id)
          ? item.expand.product_id[0]
          : item.expand?.product_id
        return {
          id: item.id,
          name: product?.name || item.product_id || 'Product',
          quantity: Number(item.quantity_sold) || 0,
          price: Number(item.price_at_sale) || 0,
        }
      }),
    })
  }

  res.json(history)
}))

// A Vercel function can send back at most about 4.5 MB per request. One month
// of this store's receipts is over 5 MB of JSON (5.4 MB for Dec 1-15) and a
// whole month is double that, so asking for them in a single response made
// Transaction Logs fail with "Unable to load transactions". With a `page`
// query the same data comes back a page at a time (about 1 KB per receipt, so
// a default page is roughly 0.4 MB); without one the response is the plain
// array it always was.
const RECEIPTS_DEFAULT_PAGE_SIZE = 400
const RECEIPTS_MAX_PAGE_SIZE = 500

async function loadReceipts(query = {}) {
  const q = String(query?.q || '').trim().toLowerCase()
  const cashierName = String(query?.cashierName || '').trim().toLowerCase()
  const status = String(query?.status || 'all').trim().toLowerCase()
  const action = String(query?.action || 'all').trim().toLowerCase()
  const fromDate = String(query?.fromDate || '').trim()
  const toDate = String(query?.toDate || '').trim()
  const page = Number.parseInt(query?.page, 10)
  const paged = Number.isInteger(page) && page >= 1
  const perPage = Math.min(RECEIPTS_MAX_PAGE_SIZE, Math.max(50, Number.parseInt(query?.perPage, 10) || RECEIPTS_DEFAULT_PAGE_SIZE))

  const fromTime = phDateStringToUtcMillis(fromDate, false)
  const toTime = phDateStringToUtcMillis(toDate, true)
  const receiptsDateFilter = buildCreatedAtRangeFilter(
    fromTime === null ? null : new Date(fromTime),
    toTime === null ? null : new Date(toTime),
    { includeMissing: false },
  )

  let sales
  let pageInfo = null
  if (paged) {
    // -id breaks ties so two sales stamped the same instant never swap places
    // between pages. The total is only counted on request (skipTotal=1 on the
    // pages after the first) because counting is real work on every page.
    const result = await (await pbCollection('sales')).getList(page, perPage, {
      sort: '-created_at,-created,-id',
      expand: 'cashier_id',
      fields: RECEIPT_SALE_FIELDS,
      skipTotal: String(query?.skipTotal || '') === '1',
      ...(receiptsDateFilter ? { filter: receiptsDateFilter } : {}),
    })
    sales = result.items
    pageInfo = { page, perPage, totalItems: result.totalItems, totalPages: result.totalPages }
  } else {
    sales = await (await pbCollection('sales')).getFullList({
      sort: '-created_at,-created',
      expand: 'cashier_id',
      fields: RECEIPT_SALE_FIELDS,
      perPage: 500,
      ...(receiptsDateFilter ? { filter: receiptsDateFilter } : {}),
    })
  }
  // Chunked instead of one giant OR-filter across every sale id -- see
  // fetchByIdChunks' comment for the live incident this avoids (a wide
  // enough date range here hits the identical filter-length failure that
  // broke /api/dashboard).
  const itemsBySaleId = groupSaleItemsBySaleId(
    await fetchByIdChunks('sale_items', 'sale_id', sales.map((sale) => sale.id), { expand: 'product_id', sort: 'created', fields: RECEIPT_ITEM_FIELDS }),
  )

  const records = sales.map((sale) => receiptRecordFromSale(sale, itemsBySaleId.get(sale.id) || []))

  const matching = records.filter((record) => {
    const createdTime = new Date(record.createdAt).getTime()
    const queryMatches = !q || [
      record.transactionNo,
      record.receiptNo,
      record.cashierName,
      record.customerName,
      record.paymentMethod,
      ...(record.items || []).flatMap((item) => [item.name, item.barcode, item.category]),
    ].some((value) => String(value || '').toLowerCase().includes(q))
    const cashierMatches = !cashierName || String(record.cashierName || '').toLowerCase() === cashierName
    const statusMatches = status === 'all' || String(record.rawStatus || '').toLowerCase() === status
    const actionMatches = action === 'all'
      || (action === 'reprintable' && record.rawStatus !== 'voided')
      || (action === 'voided' && record.rawStatus === 'voided')
    const dateMatches = (!fromTime || createdTime >= fromTime) && (!toTime || createdTime <= toTime)
    return queryMatches && cashierMatches && statusMatches && actionMatches && dateMatches
  })
  return pageInfo ? { ...pageInfo, items: matching } : matching
}

app.get('/api/receipts', asyncRoute(async (req, res) => {
  res.json(await loadReceipts(req.query))
}))

app.get('/api/cashier/next-transaction-number', asyncRoute(async (_req, res) => {
  res.json({ transactionNo: await nextTransactionNumber() })
}))

app.post('/api/cashier/sales', asyncRoute(async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  const cashierId = String(req.body?.cashierId || '').trim()
  const paymentMethod = req.body?.paymentMethod === 'gcash' ? 'gcash' : 'cash'
  const refNumber = String(req.body?.refNumber || '').trim()
  const totalAmount = Number(req.body?.totalAmount) || 0
  const subtotalAmount = Number(req.body?.subtotalAmount) || totalAmount
  const discountPercent = Number(req.body?.discountPercent) || 0
  const discountAmount = Number(req.body?.discountAmount) || 0
  const transactionNo = await nextTransactionNumber()
  const customerName = String(req.body?.customerName || '').trim().slice(0, 120)

  if (!cashierId) return res.status(400).json({ error: 'Cashier is required.' })
  if (items.length === 0) return res.status(400).json({ error: 'Sale must have at least one item.' })
  // A manager-approved 100% discount is a legitimate, fully-comped sale
  // (e.g. senior/PWD + promo stacking, an employee freebie, a documented
  // damaged-goods write-off) -- only a negative total indicates a real
  // pricing error.
  if (totalAmount < 0) return res.status(400).json({ error: 'Sale total cannot be negative.' })

  const products = await pbCollection('products')
  const saleItems = await pbCollection('sale_items')
  const sales = await pbCollection('sales')

  const productRecords = []
  for (const item of items) {
    const product = await products.getOne(item.productId)
    // Defense in depth: the barcode lookup that populates the cart already
    // excludes archived/deleted/inactive products (isSellable, not
    // isCatalogActive -- see that function's comment), but a sale request
    // built from a stale cached productId must not slip past that check
    // entirely.
    if (!isSellable(product)) {
      return res.status(409).json({ error: `"${product.name}" is not available for sale.` })
    }
    const quantity = Number(item.quantity) || 0
    if (quantity <= 0) return res.status(400).json({ error: `Invalid quantity for "${product.name}".` })

    const matchingUnit = parseSellingUnits(product.selling_units).find((unit) => String(unit?.barcode || '').trim() === String(item.barcode || '').trim())
    const conversion = Number(item.conversion) > 0
      ? Number(item.conversion)
      : (Number(matchingUnit?.conversion) > 0 ? Number(matchingUnit.conversion) : 1)
    const baseQuantity = quantity * conversion

    if ((Number(product.quantity) || 0) < baseQuantity) {
      return res.status(409).json({ error: `"${product.name}" has only ${product.quantity || 0} base unit(s) left.` })
    }

    productRecords.push({ product, item, quantity, baseQuantity })
  }

  const sale = await sales.create({
    transaction_no: transactionNo,
    cashier_id: cashierId,
    customer_name: customerName,
    total_amount: totalAmount,
    subtotal_amount: subtotalAmount,
    discount_percent: discountPercent,
    discount_amount: discountAmount,
    payment_method: paymentMethod,
    ref_number: refNumber,
    status: 'completed',
    created_at: new Date().toISOString(),
  })

  for (const { product, item, quantity, baseQuantity } of productRecords) {
    const previousQty = quantizeQty(product.quantity)
    const nextQty = Math.max(0, quantizeQty(previousQty - baseQuantity))
    await saleItems.create({
      sale_id: sale.id,
      product_id: product.id,
      quantity_sold: quantity,
      price_at_sale: Number(item.price) || Number(product.price) || 0,
      base_quantity_sold: baseQuantity,
      matching_unit_barcode: String(item.barcode || '').trim(),
    })
    await products.update(product.id, {
      quantity: numberFieldValue(nextQty),
    })
    await createStockMovement({
      productId: product.id,
      movementType: 'sale',
      quantity: baseQuantity,
      previousQuantity: previousQty,
      newQuantity: nextQty,
      referenceType: 'sale',
      referenceId: sale.id,
      userId: cashierId,
      notes: `Sale ${transactionNo}`,
      createdAt: sale.created_at || new Date().toISOString(),
    })
  }

  await createLog({
    userId: cashierId,
    action: 'Sale',
    detail: `Completed transaction ${transactionNo} - PHP ${totalAmount.toFixed(2)}`,
  })

  if (discountAmount > 0 || discountPercent > 0) {
    await createLog({
      userId: cashierId,
      action: 'Discount',
      detail: `Applied ${discountPercent}% discount (${discountAmount.toFixed(2)} off ${subtotalAmount.toFixed(2)}) on transaction ${transactionNo}`,
    })
  }

  res.status(201).json({ id: sale.id, transactionNo, totalAmount, subtotalAmount, discountPercent, discountAmount })
}))

app.post('/api/cashier/sales/:id/void', asyncRoute(async (req, res) => {
  const saleId = String(req.params.id || '').trim()
  const cashierId = String(req.body?.cashierId || '').trim()
  const reason = String(req.body?.reason || '').trim()
  if (!saleId) return res.status(400).json({ error: 'Sale is required.' })

  const approver = await authorizeManagerApproval({
    code: req.body?.code,
    email: req.body?.email,
    password: req.body?.password,
  })

  const sales = await pbCollection('sales')
  const saleItems = await pbCollection('sale_items')
  const products = await pbCollection('products')
  const sale = await sales.getOne(saleId).catch((error) => {
    if (error.status === 404) return null
    throw error
  })

  if (!sale) return res.status(404).json({ error: 'Completed sale not found.' })
  if ((sale.status || 'completed') === 'voided') {
    return res.status(409).json({ error: 'This transaction has already been voided.' })
  }

  const items = await saleItems.getFullList({
    filter: pb.filter('sale_id = {:saleId}', { saleId }),
  })

  for (const item of items) {
    const productId = productRelationId(item.product_id)
    if (!productId) continue
    const product = await products.getOne(productId)
    const previousQty = quantizeQty(product.quantity)
    let returnedQty = Number(item.base_quantity_sold) || 0
    if (!returnedQty) {
      // Fallback: try to infer conversion from matching_unit_barcode or unit price
      const sellingUnits = parseSellingUnits(product.selling_units ?? product.sellingUnits)
      const matchingByBarcode = sellingUnits.find((u) => String(u?.barcode || '').trim() && String(u.barcode).trim() === String(item.matching_unit_barcode || '').trim())
      if (matchingByBarcode) {
        returnedQty = (Number(item.quantity_sold) || 0) * (Number(matchingByBarcode.conversion) > 0 ? Number(matchingByBarcode.conversion) : 1)
      } else {
        const matchingByPrice = sellingUnits.find((u) => Number(u?.price) && Number(u.price) === Number(item.price_at_sale))
        if (matchingByPrice) {
          returnedQty = (Number(item.quantity_sold) || 0) * (Number(matchingByPrice.conversion) > 0 ? Number(matchingByPrice.conversion) : 1)
        } else {
          // Last resort: assume quantity_sold is already base units
          returnedQty = Number(item.quantity_sold) || 0
        }
      }
    }
    const nextQty = quantizeQty(previousQty + returnedQty)
    await products.update(product.id, {
      quantity: numberFieldValue(nextQty),
    })
    await createStockMovement({
      productId: product.id,
      movementType: 'void_return',
      quantity: returnedQty,
      previousQuantity: previousQty,
      newQuantity: nextQty,
      referenceType: 'void',
      referenceId: sale.id,
      userId: cashierId || productRelationId(sale.cashier_id),
      notes: `Voided sale ${sale.transaction_no || sale.id}${reason ? `: ${reason}` : ''}`,
    })
  }

  const updatedSale = await sales.update(saleId, {
    status: 'voided',
    voided_by: approver.id || '',
  })

  await createLog({
    userId: cashierId || productRelationId(sale.cashier_id),
    action: 'Transaction Void',
    detail: `Voided completed transaction ${sale.transaction_no || sale.id} approved by ${approver.name}${reason ? ` (${reason})` : ''}`,
  })

  res.json({
    ok: true,
    sale: {
      id: updatedSale.id,
      transactionNo: updatedSale.transaction_no || updatedSale.id,
      status: updatedSale.status || 'voided',
      approvedBy: approver.name,
      voidedAt: new Date().toISOString(),
    },
  })
}))

// Checks a product's full barcode set (its main barcode AND every
// selling-unit barcode) against every OTHER product's barcode set. Only the
// main `barcode` field is protected by a database-level unique index
// (idx_products_barcode_nonempty) -- selling-unit barcodes have no such
// constraint anywhere, so a case/tie/pack price tier could silently reuse a
// different product's barcode with nothing to catch it. This is the same
// gap the Tauri admin's createProduct/updateProduct already close locally;
// the web admin route had no equivalent check at all.
function matchProductBarcodeOwner(records, barcodes, excludeId = null) {
  const wanted = new Set((barcodes || []).filter(Boolean))
  if (!wanted.size) return null
  for (const record of records) {
    if (record.id === excludeId) continue
    const hit = getProductBarcodes(record).find((barcode) => wanted.has(barcode))
    if (hit) return { product: record, barcode: hit }
  }
  return null
}

async function findProductBarcodeOwner(barcodes, excludeId = null) {
  const records = await (await pbCollection('products')).getFullList({
    fields: 'id,name,barcode,selling_units,sellingUnits',
  })
  return matchProductBarcodeOwner(records, barcodes, excludeId)
}

app.post('/api/products', upload.single('product_img'), asyncRoute(async (req, res) => {
  const body = productRequestBody(req)
  const categoryId = await getOrCreateCategoryId(body.category)
  const payload = productRecordPayload(body, categoryId, req.file)
  if (!String(body.name || '').trim()) return res.status(400).json({ error: 'Product name is required.' })

  const collision = await findProductBarcodeOwner(getProductBarcodes(payload))
  if (collision) {
    return res.status(409).json({ error: `Barcode ${collision.barcode} already belongs to "${collision.product.name}". Edit that product instead of adding a duplicate.` })
  }

  const created = await (await pbCollection('products')).create(payload, { expand: 'category' })
  await createLog({ action: 'Product', detail: `Added product "${body.name}"` })
  res.status(201).json(toProduct(created))
}))

app.patch('/api/products/:id', upload.single('product_img'), asyncRoute(async (req, res) => {
  const body = productRequestBody(req)
  const categoryId = await getOrCreateCategoryId(body.category)
  const payload = productRecordPayload(body, categoryId, req.file)
  if (!String(body.name || '').trim()) return res.status(400).json({ error: 'Product name is required.' })

  const collision = await findProductBarcodeOwner(getProductBarcodes(payload), req.params.id)
  if (collision) {
    return res.status(409).json({ error: `Barcode ${collision.barcode} already belongs to "${collision.product.name}". Choose a different barcode.` })
  }

  const updated = await (await pbCollection('products')).update(req.params.id, payload, { expand: 'category' })
  await createLog({ action: 'Product', detail: `Updated product "${body.name}"` })
  res.json(toProduct(updated))
}))

app.delete('/api/products/:id', asyncRoute(async (req, res) => {
  const products = await pbCollection('products')
  const product = await products.getOne(req.params.id).catch(() => null)
  if (!product) return res.status(404).json({ error: 'Product was not found.' })
  if (!['archived', 'deleted'].includes(product.lifecycle_status || 'active')) {
    return res.status(409).json({ error: 'Archive this product before permanently deleting it.' })
  }
  try {
    await products.delete(req.params.id)
  } catch (error) {
    const message = error?.message || ''
    const isRelationConstraint = /required relation|relation reference|foreign key|dependent/i.test(message)
    if (!isRelationConstraint && error?.status !== 404) throw error
    if (isRelationConstraint) {
      return res.status(409).json({
        error: 'This product cannot be permanently deleted because it has sales or inventory history. Keep it archived instead.',
      })
    }
  }

  await createLog({
    action: 'Product',
    detail: `Permanently deleted unused product ${req.params.id}`,
  })
  res.status(204).end()
}))

app.post('/api/inventory/scan', asyncRoute(async (req, res) => {
  const barcode = String(req.body.barcode || '').trim()
  const productId = String(req.body.productId || '').trim()
  if (!barcode && !productId) return res.status(400).json({ error: 'Barcode or product is required.' })

  const products = await pbCollection('products')
  const record = productId
    ? await products.getOne(productId, { expand: 'category' }).catch(() => null)
    : await findProductByScanBarcode(barcode)
  if (!record) return res.status(404).json({ error: barcode ? `No product found for barcode "${barcode}".` : 'No product found.' })

  const fractional = isFractional(record)
  const qty = fractional ? Math.max(0.001, quantizeQty(req.body.qty)) : Math.max(1, Math.floor(Number(req.body.qty) || 1))
  const matchingUnit = parseSellingUnits(record.selling_units).find((unit) => String(unit?.barcode || '').trim() === barcode)
  const requestConversion = Number(req.body.unitConversion)
  const conversion = Number(matchingUnit?.conversion) > 0
    ? Number(matchingUnit.conversion)
    : (Number.isFinite(requestConversion) && requestConversion > 0 ? requestConversion : 1)
  const previousQty = quantizeQty(record.quantity)
  const movementQty = quantizeQty(qty * conversion)
  const nextQty = quantizeQty(previousQty + movementQty)
  const updated = await products.update(record.id, { quantity: numberFieldValue(nextQty) }, { expand: 'category' })
  await createStockMovement({
    productId: record.id,
    movementType: 'stock_in',
    quantity: movementQty,
    previousQuantity: previousQty,
    newQuantity: nextQty,
    referenceType: 'inventory_scan',
    notes: `Stock in by ${barcode ? `barcode ${barcode}` : `${qty} ${req.body.unitLabel || 'unit(s)'}`}`,
    userId: req.adminUser?.id,
  })
  await createLog({ action: 'Stock Update', detail: `Added ${movementQty} base unit(s) to "${record.name}"` })
  res.json(toProduct(updated))
}))

app.post('/api/inventory/stock-out', asyncRoute(async (req, res) => {
  const barcode = String(req.body.barcode || '').trim()
  const productId = String(req.body.productId || '').trim()
  const reason = String(req.body.reason || 'other').trim()
  const note = String(req.body.note || '').trim()
  if (!barcode && !productId) return res.status(400).json({ error: 'Barcode or product is required.' })

  const products = await pbCollection('products')
  const record = productId
    ? await products.getOne(productId, { expand: 'category' }).catch(() => null)
    : await findProductByScanBarcode(barcode)
  if (!record) return res.status(404).json({ error: barcode ? `No product found for barcode "${barcode}".` : 'No product found.' })

  const fractional = isFractional(record)
  const qty = fractional ? Math.max(0.001, quantizeQty(req.body.qty)) : Math.max(1, Math.floor(Number(req.body.qty) || 1))
  const matchingUnit = parseSellingUnits(record.selling_units).find((unit) => String(unit?.barcode || '').trim() === barcode)
  const requestConversion = Number(req.body.unitConversion)
  const conversion = Number(matchingUnit?.conversion) > 0
    ? Number(matchingUnit.conversion)
    : (Number.isFinite(requestConversion) && requestConversion > 0 ? requestConversion : 1)
  const currentQty = quantizeQty(record.quantity)
  const baseUnitsToRemove = quantizeQty(qty * conversion)
  if (currentQty < baseUnitsToRemove) return res.status(409).json({ error: `"${record.name}" has only ${currentQty} base unit(s) in stock.` })

  const nextQty = quantizeQty(currentQty - baseUnitsToRemove)
  const updated = await products.update(record.id, {
    quantity: numberFieldValue(nextQty),
  }, { expand: 'category' })
  await createStockMovement({
    productId: record.id,
    movementType: 'stock_out',
    quantity: baseUnitsToRemove,
    previousQuantity: currentQty,
    newQuantity: nextQty,
    referenceType: 'stock_out',
    notes: `${reason}${note ? ` (${note})` : ''}`,
    userId: req.adminUser?.id,
  })
  await createLog({
    action: 'Stock Out',
    detail: `Removed ${baseUnitsToRemove} base unit(s) from "${record.name}" - ${reason}${note ? ` (${note})` : ''}`,
  })
  res.json(toProduct(updated))
}))

app.get('/api/inventory/fsn', asyncRoute(async (_req, res) => {
  const now = new Date()
  const products = (await listRecords('products', '?expand=category&perPage=500')).map(toProduct)
  const sales = await listRecords('sales', '?filter=status!="voided"&perPage=500')
  const saleItems = await listRecords('sale_items', '?expand=product_id&perPage=500')
  // sale_adjustments may not exist on an un-migrated PocketBase instance
  // (M1's schema migration is additive and applied separately) -- fall back
  // to no netting rather than failing the whole report.
  const adjustments = await listRecords('sale_adjustments', '?perPage=500').catch(() => [])
  const metrics = buildSalesMetrics(products, sales, saleItems, adjustments, now)
  const classified = products.map((product) => classifyFsnProduct(product, metrics.get(product.id), now))
  res.json(classified)
}))

function staffRoleFromRequest(req) {
  return String(req.query?.role || req.body?.role || 'cashier').trim() === 'manager' ? 'manager' : 'cashier'
}

function isManagerStaffRecord(record = {}) {
  return record.role === 'manager' || (record.role === 'cashier' && String(record.void_barcode || '').startsWith('92'))
}

app.get('/api/cashiers', asyncRoute(async (req, res) => {
  const role = staffRoleFromRequest(req)
  const records = await listRecords('users', '?sort=email&perPage=500')
  const staffRecords = records.filter((record) => (
    role === 'manager'
      ? isManagerStaffRecord(record)
      : record.role === 'cashier' && !isManagerStaffRecord(record)
  ))
  const salesByCashier = await getSalesByCashier()
  res.json(staffRecords.map((record) => toCashier(record, salesByCashier.get(record.id))))
}))

app.post('/api/cashiers', upload.single('profile_img'), asyncRoute(async (req, res) => {
  const payload = cashierFormData(req.body || {}, req.file)
  if (!payload.name || !payload.email) {
    return res.status(400).json({ error: 'Name and email are required.' })
  }
  // S6: reject a missing/weak password outright instead of letting
  // cashierPayload fall back to a predictable shared default -- the admin
  // UI already enforces this client-side; this is the server-side backstop
  // for a direct API call that skips the form.
  if (!payload.password || payload.password.length < 8) {
    return res.status(400).json({ error: 'A password of at least 8 characters is required for a new account.' })
  }

  const created = await (await pbCollection('users')).create(payload)
  const staffRole = staffRoleFromRequest(req)
  await createLog({ action: staffRole === 'manager' ? 'Manager' : 'Cashier', detail: `Added ${staffRole} "${payload.email}"` })
  res.status(201).json(toCashier(created))
}))

app.patch('/api/cashiers/:id', upload.single('profile_img'), asyncRoute(async (req, res) => {
  const payload = cashierPatchPayload(req.body || {}, req.file)
  const updated = await (await pbCollection('users')).update(req.params.id, payload)
  const staffRole = staffRoleFromRequest(req)
  await createLog({ action: staffRole === 'manager' ? 'Manager' : 'Cashier', detail: `Updated ${staffRole} "${payload.email || updated.email}"` })
  res.json(toCashier(updated))
}))

app.get('/api/settings/cashiers', asyncRoute(async (_req, res) => {
  const records = (await listRecords('users', '?filter=role%3D%22cashier%22&sort=email&perPage=500'))
    .filter((record) => !isManagerStaffRecord(record))
  const salesByCashier = await getSalesByCashier()
  res.json(records.map((record) => toCashier(record, salesByCashier.get(record.id))))
}))

app.get('/api/settings/admins', asyncRoute(async (_req, res) => {
  const records = await listRecords('users', '?filter=role="admin"&sort=email&perPage=500')
  res.json(records.map(toUserAccount))
}))

app.patch('/api/settings/cashiers/:id/quick-login', asyncRoute(async (req, res) => {
  const enabled = Boolean(req.body?.enabled)
  const updated = await (await pbCollection('users')).update(req.params.id, {
    quick_login_enabled: enabled,
    ...(enabled ? { emailVisibility: true } : {}),
  })
  await createLog({
    action: 'Settings',
    detail: `${enabled ? 'Enabled' : 'Disabled'} quick login for "${updated.email}"`,
  })
  res.json(toCashier(updated))
}))

app.patch('/api/settings/admins/:id/quick-login', asyncRoute(async (req, res) => {
  const enabled = Boolean(req.body?.enabled)
  const updated = await (await pbCollection('users')).update(req.params.id, {
    quick_login_enabled: enabled,
    ...(enabled ? { emailVisibility: true } : {}),
  })
  await createLog({
    action: 'Settings',
    detail: `${enabled ? 'Enabled' : 'Disabled'} admin quick login for "${updated.email}"`,
  })
  res.json(toUserAccount(updated))
}))

app.patch('/api/settings/admins/:id/authorization-barcode', asyncRoute(async (req, res) => {
  const barcode = String(req.body?.barcode || '').trim()
  if (!barcode) return res.status(400).json({ error: 'Authorization barcode is required.' })

  const created = await (await pbCollection('authorization_barcodes')).create({
    code: barcode,
    label: 'Void and Discount Approval',
    purpose: 'void_discount',
    status: 'active',
    generated_by: req.params.id,
  })
  await createLog({
    action: 'Settings',
    detail: 'Generated authorization barcode for void and discount approvals',
  })
  res.json(created)
}))

app.get('/api/barcodes/product/next', asyncRoute(async (_req, res) => {
  res.json({ barcode: await nextProductBarcode() })
}))

function toProductBarcodeLabel(record) {
  const generatedBy = Array.isArray(record.expand?.generated_by)
    ? record.expand.generated_by[0]
    : record.expand?.generated_by

  return {
    id: record.id,
    title: record.title,
    value: record.code,
    meta: `Generated by ${generatedBy?.name || generatedBy?.email || 'Admin'}`,
    createdAt: record.created,
  }
}

app.get('/api/barcodes/product-labels', asyncRoute(async (_req, res) => {
  const labels = await pbCollection('product_barcode_labels')
  const records = await labels.getFullList({ sort: '-created', expand: 'generated_by' })
  res.json(records.map(toProductBarcodeLabel))
}))

app.post('/api/barcodes/product-labels', asyncRoute(async (req, res) => {
  const title = String(req.body?.title || '').trim()
  if (!title) return res.status(400).json({ error: 'Barcode label is required.' })

  const barcode = await nextProductBarcode()
  const labels = await pbCollection('product_barcode_labels')
  const created = await labels.create({
    code: barcode,
    title,
    generated_by: req.adminUser?.id || undefined,
  }, { expand: 'generated_by' })
  await createLog({
    userId: req.adminUser?.id,
    action: 'Barcode',
    detail: `Generated product barcode "${title}" (${barcode})`,
  })
  res.status(201).json(toProductBarcodeLabel(created))
}))

app.patch('/api/barcodes/product-labels/:id', asyncRoute(async (req, res) => {
  const title = String(req.body?.title || '').trim()
  if (!title) return res.status(400).json({ error: 'Barcode label is required.' })

  const labels = await pbCollection('product_barcode_labels')
  const updated = await labels.update(req.params.id, { title }, { expand: 'generated_by' })
  res.json(toProductBarcodeLabel(updated))
}))

app.delete('/api/barcodes/product-labels/:id', asyncRoute(async (req, res) => {
  const labels = await pbCollection('product_barcode_labels')
  await labels.delete(req.params.id)
  res.status(204).end()
}))

app.get('/api/barcodes/authorization/latest', asyncRoute(async (_req, res) => {
  const records = await (await pbCollection('authorization_barcodes')).getFullList({
    sort: '-created',
    filter: 'status = "active"',
    expand: 'generated_by',
  })
  const latest = records[0]
  if (!latest) return res.status(204).end()

  const generatedBy = Array.isArray(latest.expand?.generated_by)
    ? latest.expand.generated_by[0]
    : latest.expand?.generated_by

  res.json({
    id: latest.id,
    barcode: latest.code,
    label: latest.label,
    status: latest.status,
    generatedBy: generatedBy?.name || generatedBy?.email || 'Admin',
    createdAt: latest.created,
  })
}))

app.get('/api/barcodes/authorization', asyncRoute(async (_req, res) => {
  const records = await (await pbCollection('authorization_barcodes')).getFullList({
    sort: '-created',
    expand: 'generated_by',
  })

  res.json(records.map((record) => {
    const generatedBy = Array.isArray(record.expand?.generated_by)
      ? record.expand.generated_by[0]
      : record.expand?.generated_by

    return {
      id: record.id,
      barcode: record.code,
      label: record.label,
      status: record.status,
      generatedBy: generatedBy?.name || generatedBy?.email || 'Admin',
      createdAt: record.created,
    }
  }))
}))

app.patch('/api/barcodes/authorization/:id/status', asyncRoute(async (req, res) => {
  const status = req.body?.status === 'revoked' ? 'revoked' : 'active'
  const updated = await (await pbCollection('authorization_barcodes')).update(req.params.id, { status }, {
    expand: 'generated_by',
  })
  const generatedBy = Array.isArray(updated.expand?.generated_by)
    ? updated.expand.generated_by[0]
    : updated.expand?.generated_by

  await createLog({
    action: 'Settings',
    detail: `${status === 'active' ? 'Enabled' : 'Disabled'} authorization barcode ${updated.code}`,
  })

  res.json({
    id: updated.id,
    barcode: updated.code,
    label: updated.label,
    status: updated.status,
    generatedBy: generatedBy?.name || generatedBy?.email || 'Admin',
    createdAt: updated.created,
  })
}))

app.delete('/api/barcodes/authorization/:id', asyncRoute(async (req, res) => {
  await (await pbCollection('authorization_barcodes')).delete(req.params.id)
  await createLog({
    action: 'Settings',
    detail: `Deleted authorization barcode ${req.params.id}`,
  })
  res.status(204).end()
}))

app.post('/api/barcodes/authorization', asyncRoute(async (req, res) => {
  const email = String(req.body?.email || '').trim()
  const password = String(req.body?.password || '')
  if (!email || !password) return res.status(400).json({ error: 'Admin password is required.' })

  const user = await authenticateAdminUser(email, password)
  const barcode = await nextAuthorizationBarcode()
  const created = await (await pbCollection('authorization_barcodes')).create({
    code: barcode,
    label: 'Void and Discount Approval',
    purpose: 'void_discount',
    status: 'active',
    generated_by: user.id,
  })
  await createLog({
    userId: user.id,
    action: 'Settings',
    detail: 'Generated authorization barcode for void and discount approvals',
  })
  res.status(201).json({
    id: created.id,
    barcode: created.code,
    label: created.label,
    status: created.status,
    generatedBy: user.name || user.email,
    createdAt: created.created,
  })
}))

app.get('/api/auth/quick-login-accounts', asyncRoute(async (_req, res) => {
  const records = await (await pbCollection('users')).getFullList({
    sort: 'email',
    filter: 'role="admin" && quick_login_enabled=true && status!="inactive"',
  })
  res.json(records.map(toUserAccount))
}))

app.get('/api/cashier/quick-login-accounts', asyncRoute(async (_req, res) => {
  const records = await (await pbCollection('users')).getFullList({
    sort: 'email',
    filter: 'role="cashier" && quick_login_enabled=true && status!="inactive"',
  })
  // Never hand a cashier terminal another account's approval barcode: a
  // 92-prefixed void_barcode marks a cashier-role account that can also
  // approve overrides, and cashierBarcode is the raw code itself. Both are
  // stripped from this list-for-quick-switching endpoint; a barcode scan
  // still verifies live against POST /api/cashier/auth/barcode.
  res.json(
    records
      .filter((record) => !String(record.void_barcode || '').startsWith('92'))
      .map((record) => {
        // eslint-disable-next-line no-unused-vars -- destructured only to omit it from the response
        const { cashierBarcode, ...cashier } = toCashier(record)
        return cashier
      }),
  )
}))

app.delete('/api/cashiers/:id', asyncRoute(async (req, res) => {
  const targetId = req.params.id
  // S7: this endpoint had no guard at all -- it would happily delete the
  // caller's own account, or the last remaining admin, locking everyone out
  // of the admin area with no recovery path short of direct PocketBase
  // access. accountDeletionError is shared with the Tauri app's own local
  // deleteCashier so both enforce the identical rule.
  const selfDeleteError = accountDeletionError({ targetId, callerId: req.adminUser?.id })
  if (selfDeleteError) return res.status(400).json({ error: selfDeleteError })

  const users = await pbCollection('users')
  const target = await users.getOne(targetId).catch((error) => {
    if (error?.status === 404) return null
    throw error
  })
  if (!target) return res.status(404).json({ error: 'Account not found.' })

  const otherAdmins = target.role === 'admin'
    ? await users.getList(1, 1, {
      filter: pb.filter('role = "admin" && id != {:id}', { id: targetId }),
      fields: 'id',
    })
    : null
  const deletionError = accountDeletionError({
    targetId,
    callerId: req.adminUser?.id,
    targetRole: target.role,
    otherAdminCount: otherAdmins?.totalItems,
  })
  if (deletionError) return res.status(400).json({ error: deletionError })

  await users.delete(targetId)
  await createLog({ action: 'Cashier', detail: `Removed ${target.role === 'admin' ? 'admin' : 'cashier'} "${target.email || targetId}"` })
  res.status(204).end()
}))

// Bounded by ?fromDate=&toDate= (ISO instants, either side optional). With no
// range this still returns everything, for callers that explicitly mean "all
// dates" -- but every in-app reader now passes the window it needs, since the
// full collection is far past Vercel's ~4.5 MB response limit.
app.get('/api/activity-logs', asyncRoute(async (req, res) => {
  let range
  try {
    range = parseActivityLogRange({ fromDate: req.query?.fromDate, toDate: req.query?.toDate })
  } catch (error) {
    return res.status(400).json({ error: error.message })
  }
  const { filter, params } = buildActivityLogsFilter({ fromISO: range.fromISO, toISO: range.toISO })
  const records = await (await pbCollection('activity_logs')).getFullList({
    sort: '-timestamp,-created',
    expand: 'user_id',
    fields: ACTIVITY_LOG_FIELDS,
    ...(filter ? { filter: pb.filter(filter, params) } : {}),
  })
  res.json(records.map(toActivityLog))
}))

app.post('/api/audit-reviews', asyncRoute(async (req, res) => {
  const reviewedBy = String(req.body?.reviewedBy || '').trim()
    || (await (await pbCollection('users')).getFirstListItem('role="admin"', { fields: 'id' }).catch(() => null))?.id
  if (!reviewedBy) return res.status(400).json({ error: 'Admin reviewer is required.' })

  const fromDate = String(req.body?.fromDate || '').trim()
  const toDate = String(req.body?.toDate || '').trim()
  const reviewedAt = new Date().toISOString()
  const created = await (await pbCollection('audit_reviews')).create({
    reviewed_by: reviewedBy,
    date_from: fromDate ? new Date(phDateStringToUtcMillis(fromDate, false)).toISOString() : reviewedAt,
    date_to: toDate ? new Date(phDateStringToUtcMillis(toDate, true)).toISOString() : reviewedAt,
    row_count: Math.max(0, Math.floor(Number(req.body?.rowCount) || 0)),
    note: String(req.body?.note || '').trim(),
    reviewed_at: reviewedAt,
  })

  await createLog({
    userId: reviewedBy,
    action: 'Audit Review',
    detail: `Marked audit range ${fromDate || 'all'} to ${toDate || 'all'} as reviewed.`,
  })

  res.status(201).json({
    id: created.id,
    reviewedAt: created.reviewed_at,
    rowCount: created.row_count,
  })
}))

function dashboardSaleSource(sale = {}) {
  const transactionNo = String(sale.transaction_no || '')
  if (['202606160001', '202606160002'].includes(transactionNo)) return 'sample'
  if (/^sal\d{12}$/.test(String(sale.id || '')) || /^99\d{12}$/.test(transactionNo)) return 'legacy'
  return 'live'
}

app.get('/api/dashboard', asyncRoute(async (req, res) => {
  const products = (await listRecords('products', '?expand=category&perPage=500')).map(toProduct)
  const source = String(req.query.source || 'all')
  const fromMillis = phDateStringToUtcMillis(req.query.from, false)
  const toMillis = phDateStringToUtcMillis(req.query.to, true)
  const from = fromMillis === null ? null : new Date(fromMillis)
  const to = toMillis === null ? null : new Date(toMillis)
  const dashboardDateFilter = buildCreatedAtRangeFilter(from, to)

  // Pushed down to the PocketBase query instead of downloading the store's
  // entire lifetime history and discarding most of it in memory. Dashboard's
  // own UI already defaults to a 30-day range, so this was the dominant cost
  // of opening the page once PocketBase moved behind the much slower
  // self-hosted/Tailscale-Funnel network path. dashboardSaleSource can't be
  // expressed as a PocketBase filter (it pattern-matches transaction_no/id
  // to classify sample/legacy/live rows), so the source filter stays exactly
  // as it was: applied in memory, after the date-bounded fetch.
  const sales = (await (await pbCollection('sales')).getFullList(
    dashboardDateFilter ? { filter: dashboardDateFilter } : {},
  )).filter((sale) => source === 'all' || dashboardSaleSource(sale) === source)

  const saleIds = sales.map((sale) => sale.id)
  const saleItems = await fetchByIdChunks('sale_items', 'sale_id', saleIds, { expand: 'product_id' })
  // sale_adjustments may not exist on an un-migrated PocketBase instance
  // (M1's schema migration is additive and applied separately) -- fall back
  // to no netting rather than failing the whole dashboard.
  const adjustments = await fetchByIdChunks('sale_adjustments', 'sale_id', saleIds).catch(() => [])
  const refundedUnits = refundedUnitsBySaleAndProduct(adjustments)
  const now = new Date()
  const { year: todayYear, month: todayMonth, day: todayDay } = phDateParts(now)
  const todayStart = phMidnight(todayYear, todayMonth, todayDay)
  const monthStart = phMidnight(todayYear, todayMonth, 1)
  const yesterdayStart = phMidnight(todayYear, todayMonth, todayDay - 1)
  const lastMonthStart = phMidnight(todayYear, todayMonth - 1, 1)

  const completedSales = sales.filter((sale) => (sale.status || 'completed') !== 'voided')
  const dailySales = completedSales
    .filter((sale) => new Date(sale.created_at || sale.created) >= todayStart)
    .reduce((sum, sale) => sum + netSaleAmount(sale), 0)
  const yesterdaySales = completedSales
    .filter((sale) => {
      const created = saleDate(sale)
      return created >= yesterdayStart && created < todayStart
    })
    .reduce((sum, sale) => sum + netSaleAmount(sale), 0)
  const monthlySales = completedSales
    .filter((sale) => new Date(sale.created_at || sale.created) >= monthStart)
    .reduce((sum, sale) => sum + netSaleAmount(sale), 0)
  const lastMonthSales = completedSales
    .filter((sale) => {
      const created = saleDate(sale)
      return created >= lastMonthStart && created < monthStart
    })
    .reduce((sum, sale) => sum + netSaleAmount(sale), 0)
  const totalRevenue = completedSales.reduce((sum, sale) => sum + netSaleAmount(sale), 0)
  // Stock-composition stats only count the active catalog (see
  // src/utils/productLifecycle.js); productsById below stays on the
  // unfiltered `products` list since resolving a past sale item's product
  // name must keep working after that product is archived/deleted.
  const catalogProducts = products.filter(isCatalogActive)
  const currentStockUnits = catalogProducts.reduce((sum, product) => sum + (Number(product.qty) || 0), 0)

  const criticalStockProducts = catalogProducts
    .filter(isCriticalStock)
    .sort((a, b) => (Number(a.qty) || 0) - (Number(b.qty) || 0))
  const criticalAlerts = criticalStockProducts
    .slice(0, 5)
    .map((product) => ({ name: product.name, left: product.qty }))

  // Net units per (sale, product) before rolling up into the per-product
  // breakdown, rather than summing raw quantity_sold -- see M1 in
  // POS_AUDIT_REGISTER.md: refunds net out of units-sold/FSN analytics, not
  // just revenue.
  const productsById = new Map(products.map((product) => [product.id, product]))
  const rawUnitsBySaleProduct = new Map()
  for (const item of saleItems) {
    const saleId = Array.isArray(item.sale_id) ? item.sale_id[0] : item.sale_id
    const productId = Array.isArray(item.product_id) ? item.product_id[0] : item.product_id
    if (!productId) continue
    const expandedProduct = Array.isArray(item.expand?.product_id)
      ? item.expand.product_id[0]
      : item.expand?.product_id
    const key = `${saleId}:${productId}`
    const existing = rawUnitsBySaleProduct.get(key) || {
      productId,
      name: expandedProduct?.name || productsById.get(productId)?.name || productId,
      category: productsById.get(productId)?.category || expandedProduct?.category || '',
      quantity: 0,
    }
    existing.quantity += Number(item.quantity_sold) || 0
    rawUnitsBySaleProduct.set(key, existing)
  }

  const productSales = new Map()
  let selectedUnitsSold = 0
  for (const [key, { productId, name, category, quantity }] of rawUnitsBySaleProduct) {
    const netQuantity = Math.max(0, quantity - (refundedUnits.get(key) || 0))
    selectedUnitsSold += netQuantity
    const current = productSales.get(productId) || { id: productId, name, category, units: 0 }
    current.units += netQuantity
    productSales.set(productId, current)
  }

  const topProducts = [...productSales.values()]
    .filter((product) => product.units > 0)
    .sort((a, b) => b.units - a.units)
    .slice(0, 5)
  const paymentTotals = completedSales.reduce((totals, sale) => {
    const amount = netSaleAmount(sale)
    if (String(sale.payment_method || 'cash').toLowerCase() === 'gcash') totals.gcash += amount
    else totals.cash += amount
    return totals
  }, { cash: 0, gcash: 0 })
  const inventoryHealth = [
    { label: 'In Stock', value: catalogProducts.filter((p) => p.status === 'in-stock').length, color: '#16a34a' },
    { label: 'Low', value: catalogProducts.filter((p) => p.status === 'low').length, color: '#f59e0b' },
    { label: 'Critical', value: catalogProducts.filter((p) => p.status === 'critical').length, color: '#f97316' },
    { label: 'Out of Stock', value: catalogProducts.filter((p) => p.status === 'out-of-stock').length, color: '#ef4444' },
  ]
  const topCategoryMap = new Map()
  for (const product of productSales.values()) topCategoryMap.set(product.category || 'Uncategorized', (topCategoryMap.get(product.category || 'Uncategorized') || 0) + product.units)
  const hourlySales = Array.from({ length: 24 }, (_, hour) => ({
    label: `${String(hour).padStart(2, '0')}:00`,
    value: 0,
  }))
  for (const sale of completedSales) {
    const created = saleDate(sale)
    if (created < todayStart) continue
    hourlySales[phDateParts(created).hour].value += netSaleAmount(sale)
  }
  const monthlyTrend = lastMonths(8, now)
  const dailyTrend = lastDays(7, now)
  const weeklyTrend = lastWeeks(8, now)
  const yearlyTrend = lastYears(5, now)
  const monthlyTrendByKey = new Map(monthlyTrend.map((item) => [item.key, item]))
  const dailyTrendByKey = new Map(dailyTrend.map((item) => [item.key, item]))
  const weeklyTrendByKey = new Map(weeklyTrend.map((item) => [item.key, item]))
  const yearlyTrendByKey = new Map(yearlyTrend.map((item) => [item.key, item]))
  for (const sale of completedSales) {
    const created = saleDate(sale)
    const amount = netSaleAmount(sale)
    const day = dailyTrendByKey.get(dateKey(created))
    if (day) day.value += amount
    const week = weeklyTrendByKey.get(weekKey(created))
    if (week) week.value += amount
    const { year: createdYear, month: createdMonth } = phDateParts(created)
    const key = `${createdYear}-${String(createdMonth + 1).padStart(2, '0')}`
    const month = monthlyTrendByKey.get(key)
    if (month) month.value += amount
    const year = yearlyTrendByKey.get(String(createdYear))
    if (year) year.value += amount
  }
  const trend = (current, previous) => {
    if (!previous) return current > 0 ? 100 : 0
    return Math.round(((current - previous) / previous) * 100)
  }

  res.json({
    stats: {
      dailySales,
      dailySalesTrend: trend(dailySales, yesterdaySales),
      monthlySales,
      monthlySalesTrend: trend(monthlySales, lastMonthSales),
      totalRevenue,
      totalRevenueTrend: 0,
      criticalStock: criticalStockProducts.length,
      transactionCount: completedSales.length,
      averageSale: completedSales.length ? totalRevenue / completedSales.length : 0,
      cashSales: paymentTotals.cash,
      gcashSales: paymentTotals.gcash,
      unitsSold: selectedUnitsSold,
      voidCount: sales.filter((sale) => (sale.status || 'completed') === 'voided').length,
    },
    criticalAlerts,
    productInOut: [
      { label: 'Current Stock', value: currentStockUnits, color: '#4f46e5' },
      { label: 'Units Sold', value: selectedUnitsSold, color: '#16a34a' },
    ],
    topProducts,
    hourlySales,
    dailySales: dailyTrend,
    weeklySales: weeklyTrend,
    monthlySales: monthlyTrend,
    yearlySales: yearlyTrend,
    analyticsMeta: { source, from: req.query.from || '', to: req.query.to || '', salesCount: completedSales.length },
    inventoryHealth,
    paymentBreakdown: [{ label: 'Cash', value: paymentTotals.cash, color: '#16a34a' }, { label: 'GCash', value: paymentTotals.gcash, color: '#2563eb' }],
    recentTransactions: [...completedSales].sort((a, b) => saleDate(b) - saleDate(a)).slice(0, 5).map((sale) => ({ id: sale.id, transactionNo: sale.transaction_no || sale.id, amount: netSaleAmount(sale), paymentMethod: sale.payment_method || 'cash', createdAt: saleDate(sale).toISOString() })),
    topCategories: [...topCategoryMap].map(([name, units]) => ({ name, units })).sort((a, b) => b.units - a.units).slice(0, 5),
    dataQuality: {
      generatedBarcodes: catalogProducts.filter((p) => !p.barcode || String(p.barcode).startsWith('LEGACY-')).length,
      uncategorized: catalogProducts.filter((p) => !p.category || /uncategorized/i.test(p.category)).length,
      nonPositivePrices: catalogProducts.filter((p) => Number(p.price) <= 0).length,
    },
  })
}))

app.get('/api/gcash-payments', asyncRoute(async (_req, res) => {
  const records = await (await pbCollection('sales')).getFullList({
    sort: '-created_at,-created',
    expand: 'cashier_id',
  })

  res.json(records.map(gcashPaymentFromSale).filter(Boolean))
}))

app.post('/api/inventory/adjust-count', asyncRoute(async (req, res) => {
  const productId = String(req.body.productId || '').trim()
  const countedQty = quantizeQty(Number(req.body.countedQty))
  const reason = String(req.body.reason || '').trim()
  const note = String(req.body.note || '').trim()
  if (!productId) return res.status(400).json({ error: 'Product is required.' })
  if (!Number.isFinite(countedQty) || countedQty < 0) return res.status(400).json({ error: 'Physical count must be zero or greater.' })
  if (!reason) return res.status(400).json({ error: 'Adjustment reason is required.' })
  const products = await pbCollection('products')
  const record = await products.getOne(productId, { expand: 'category' }).catch(() => null)
  if (!record) return res.status(404).json({ error: 'Product was not found.' })
  if (!isFractional(record) && !Number.isInteger(countedQty)) {
    return res.status(400).json({ error: `"${record.name}" does not accept fractional quantities.` })
  }
  const previousQty = quantizeQty(record.quantity)
  const delta = quantizeQty(countedQty - previousQty)
  if (!delta) return res.status(409).json({ error: 'Physical count already matches system stock.' })
  const updated = await products.update(record.id, { quantity: numberFieldValue(countedQty) }, { expand: 'category' })
  await createStockMovement({ productId: record.id, movementType: 'adjustment', quantity: Math.abs(delta), previousQuantity: previousQty, newQuantity: countedQty, referenceType: 'physical_count', notes: `${reason}${note ? ` (${note})` : ''}`, userId: req.adminUser?.id })
  await createLog({ action: 'Inventory Adjustment', detail: `Adjusted "${record.name}" from ${previousQty} to ${countedQty} (${reason})${note ? ` - ${note}` : ''}` })
  res.json(toProduct(updated))
}))

app.get('/api/system/import-status', asyncRoute(async (_req, res) => {
  const reportsDir = path.resolve(__dirname, '..', 'migration_reports')
  const readJson = (name) => {
    try { return JSON.parse(fs.readFileSync(path.join(reportsDir, name), 'utf8')) } catch { return null }
  }
  const readTail = (name) => {
    try {
      const content = fs.readFileSync(path.join(reportsDir, name), 'utf8').trim()
      return content ? content.split(/\r?\n/).slice(-20) : []
    } catch { return [] }
  }
  res.json({ dryRun: readJson('legacy-import-dry-run.json'), result: readJson('legacy-import-result.json'), progress: readTail('legacy-import.log'), errors: readTail('legacy-import-error.log') })
}))

app.get('/api/system/backups', asyncRoute(async (_req, res) => {
  await pbCollection('products')
  res.json(await pb.backups.getFullList())
}))

function automaticBackupName(date = new Date()) {
  return `nexa_auto_${date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}.zip`
}

async function pruneAutomaticBackups() {
  const backups = await pb.backups.getFullList()
  const automatic = backups
    .filter((backup) => String(backup.key || backup.name || '').startsWith('nexa_auto_'))
    .sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0))
  for (const backup of automatic.slice(AUTO_BACKUP_RETENTION)) {
    await pb.backups.delete(backup.key || backup.name)
  }
  return automatic.slice(0, AUTO_BACKUP_RETENTION)
}

async function runAutomaticBackup() {
  if (!AUTO_BACKUP_ENABLED) return { enabled: false, created: false }
  await pbCollection('products')
  const backups = await pb.backups.getFullList()
  const latestAuto = backups
    .filter((backup) => String(backup.key || backup.name || '').startsWith('nexa_auto_'))
    .sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0))[0]
  if (latestAuto && Date.now() - new Date(latestAuto.modified || 0).getTime() < AUTO_BACKUP_INTERVAL_MS) {
    await pruneAutomaticBackups()
    return { enabled: true, created: false, latest: latestAuto.key || latestAuto.name }
  }
  const name = automaticBackupName()
  await pb.backups.create(name)
  await pruneAutomaticBackups()
  return { enabled: true, created: true, latest: name }
}

app.get('/api/system/backup-policy', asyncRoute(async (_req, res) => {
  const backups = await pb.backups.getFullList()
  const automatic = backups.filter((backup) => String(backup.key || backup.name || '').startsWith('nexa_auto_'))
  res.json({ enabled: AUTO_BACKUP_ENABLED, retention: AUTO_BACKUP_RETENTION, intervalHours: Math.round(AUTO_BACKUP_INTERVAL_MS / 3600000), automaticBackups: automatic.length, latest: automatic.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0))[0] || null })
}))

app.post('/api/system/backups/automatic', asyncRoute(async (_req, res) => {
  res.status(201).json(await runAutomaticBackup())
}))

app.get('/api/system/maintenance-report', asyncRoute(async (_req, res) => {
  const [products, saleItems] = await Promise.all([
    (await pbCollection('products')).getFullList({ fields: 'id,name,barcode,price,quantity,category', requestKey: null }),
    (await pbCollection('sale_items')).getFullList({ fields: 'id,product_id', requestKey: null }).catch(() => []),
  ])
  const barcodeGroups = new Map()
  for (const product of products) {
    const barcode = String(product.barcode || '').trim().toLowerCase()
    if (!barcode) continue
    barcodeGroups.set(barcode, [...(barcodeGroups.get(barcode) || []), product])
  }
  const productIds = new Set(products.map((product) => product.id))
  const duplicateBarcodes = [...barcodeGroups.entries()]
    .filter(([, records]) => records.length > 1)
    .map(([barcode, records]) => ({ barcode, count: records.length, products: records.map((record) => record.name) }))
  const invalidPrices = products.filter((product) => !Number.isFinite(Number(product.price)) || Number(product.price) <= 0)
  const invalidStock = products.filter((product) => !Number.isFinite(Number(product.quantity)) || Number(product.quantity) < 0)
  const uncategorized = products.filter((product) => !product.category)
  const orphanSaleItems = saleItems.filter((item) => {
    const productId = Array.isArray(item.product_id) ? item.product_id[0] : item.product_id
    return productId && !productIds.has(productId)
  })
  res.json({ checkedAt: new Date().toISOString(), products: products.length, duplicateBarcodes, invalidPrices: invalidPrices.map((item) => ({ id: item.id, name: item.name })), invalidStock: invalidStock.map((item) => ({ id: item.id, name: item.name })), uncategorized: uncategorized.map((item) => ({ id: item.id, name: item.name })), orphanSaleItems: orphanSaleItems.length })
}))

app.post('/api/system/backups', asyncRoute(async (_req, res) => {
  await pbCollection('products')
  const name = `nexa_backup_${Date.now()}.zip`
  await pb.backups.create(name)
  res.status(201).json({ name })
}))

app.post('/api/system/backups/:name/restore', asyncRoute(async (req, res) => {
  if (req.body?.confirmation !== `RESTORE ${req.params.name}`) return res.status(400).json({ error: 'Restore confirmation did not match.' })
  await pbCollection('products')
  await pb.backups.restore(req.params.name)
  res.json({ restored: req.params.name })
}))

app.use(express.static(DIST_DIR))

app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) {
    next()
    return
  }

  res.sendFile(INDEX_HTML, (error) => {
    if (error) next(error)
  })
})

app.use((error, _req, res, next) => {
  void next
  const status = error.status || 500
  if (status >= 500) console.error(error)
  res.status(status).json({
    error: error.message || 'Server error',
    details: error.details,
  })
})

export {
  app,
  RECEIPT_ITEM_FIELDS,
  RECEIPT_SALE_FIELDS,
  loadReceipts,
  buildCreatedAtRangeFilter,
  buildSalesMetrics,
  dateKey,
  groupSaleItemsBySaleId,
  lastDays,
  lastMonths,
  lastWeeks,
  lastYears,
  matchProductBarcodeOwner,
  phDateParts,
  phDateStringToUtcMillis,
  receiptRecordFromSale,
  refundedUnitsBySaleAndProduct,
  weekKey,
  weekStart,
}

if (!process.env.VERCEL) {
  const listeningServer = app.listen(PORT, () => {
    console.log(`Admin API listening on http://localhost:${PORT}`)
    console.log(`For LAN testing, open http://<this-computer-ip>:${PORT}`)
    if (AUTO_BACKUP_ENABLED) {
      const initialBackupTimer = setTimeout(() => runAutomaticBackup().catch((error) => console.error('Automatic backup failed:', error.message)), 30000)
      initialBackupTimer.unref?.()
      const backupTimer = setInterval(() => runAutomaticBackup().catch((error) => console.error('Automatic backup failed:', error.message)), AUTO_BACKUP_INTERVAL_MS)
      backupTimer.unref?.()
    }
  })
  // Anything that imports this module without VERCEL set (a script, a test)
  // otherwise gets an orphan listener on PORT that keeps the process alive
  // forever, since nothing ever closes it.
  listeningServer.unref?.()
}

export default app
