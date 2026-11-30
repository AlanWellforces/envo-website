/* eslint-disable @typescript-eslint/no-explicit-any --
   Akeneo REST payloads are untyped upstream; the value-extraction helpers here
   deliberately work on loose shapes. Typing them properly is tracked tech debt. */
import { CERT_CODES } from '../cert-codes'
import type { getPayload } from 'payload'

const AKENEO_URL    = process.env.AKENEO_URL!
const CLIENT_ID     = process.env.AKENEO_CLIENT_ID!
const CLIENT_SECRET = process.env.AKENEO_CLIENT_SECRET!
const USERNAME      = process.env.AKENEO_USERNAME!
const PASSWORD      = process.env.AKENEO_PASSWORD!

type PayloadInstance = Awaited<ReturnType<typeof getPayload>>

export async function getAkeneoToken(): Promise<string> {
  const res = await fetch(`${AKENEO_URL}/api/oauth/v1/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
    },
    body: JSON.stringify({ grant_type: 'password', username: USERNAME, password: PASSWORD }),
  })
  if (!res.ok) throw new Error(`Akeneo auth failed: ${res.status}`)
  const { access_token } = await res.json() as { access_token: string }
  return access_token
}

export async function fetchEnvoProducts(token: string, limit: number | null, sku?: string): Promise<any[]> {
  if (sku) {
    const res = await fetch(`${AKENEO_URL}/api/rest/v1/products/${encodeURIComponent(sku)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) throw new Error(`Akeneo fetch failed for SKU ${sku}: ${res.status}`)
    return [await res.json()]
  }

  const search = encodeURIComponent(JSON.stringify({
    brand: [{ operator: 'IN', value: ['envo'], locale: 'en_US' }],
  }))
  const all: any[] = []
  let page = 1
  while (true) {
    const url = `${AKENEO_URL}/api/rest/v1/products?limit=100&page=${page}&search=${search}`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`Akeneo fetch failed page ${page}: ${res.status}`)
    const body = await res.json() as { _embedded: { items: any[] } }
    const items = body._embedded?.items ?? []
    all.push(...items)
    if (items.length < 100) break
    if (limit && all.length >= limit) break
    page++
  }
  return limit ? all.slice(0, limit) : all
}

function getVal(values: any, attr: string, scope?: string, locale?: string) {
  const arr: any[] = values?.[attr]
  if (!arr?.length) return null
  if (scope) return arr.find(v => v.scope === scope && (locale == null || v.locale === locale))?.data ?? null
  return arr[0]?.data ?? null
}

function getAmount(values: any, attr: string): number | null {
  const d = getVal(values, attr)
  if (d == null) return null
  const n = typeof d === 'object' ? d?.amount : d
  return n != null ? parseFloat(n) : null
}

// Akeneo metric values carry {amount, unit} and the unit is whatever the PIM
// attribute is configured in — NOT necessarily the unit our column expects.
// Weight arrives in GRAM (signage modules weigh ~2 g), which getAmount()
// silently stored as 2 kg (external audit 2026-07-21). Convert to kilograms.
const WEIGHT_TO_KG: Record<string, number> = {
  MILLIGRAM: 1e-6,
  GRAM: 1e-3,
  KILOGRAM: 1,
  TON: 1e3,
  OUNCE: 0.0283495,
  POUND: 0.453592,
}

function getWeightKg(values: any, attr: string): number | null {
  const d = getVal(values, attr)
  if (d == null) return null
  const n = typeof d === 'object' ? d?.amount : d
  if (n == null) return null
  const amount = parseFloat(n)
  if (!Number.isFinite(amount)) return null
  const unit = typeof d === 'object' ? String(d?.unit ?? 'KILOGRAM').toUpperCase() : 'KILOGRAM'
  const factor = WEIGHT_TO_KG[unit]
  if (factor == null) {
    console.warn(`  ⚠ unknown weight unit "${unit}" on ${attr} — skipping value`)
    return null
  }
  return amount * factor
}

function getString(values: any, attr: string, scope?: string, locale?: string): string | null {
  const d = getVal(values, attr, scope, locale)
  if (d == null) return null
  if (Array.isArray(d)) return d[0] ?? null
  return String(d)
}

// Akeneo `beam_angle` is a SIMPLE SELECT; option codes encode plain degrees
// ('170'), dual-axis optics ('180_140' = 180°×140°), ranges ('15_36' = 15–36°),
// decimals ('7_3' = 7.3°) and stray '_degree' suffixes. The underscore alone
// can't tell those apart, so every irregular code is mapped explicitly
// (checked against the PIM option labels, 2026-07-31). Output is the
// display-ready string the site renders verbatim.
const BEAM_ANGLE_CODES: Record<string, string> = {
  '180_140': '180° × 140°', '10_40': '10° × 40°', '10_60': '10° × 60°', '10_65': '10° × 65°',
  '15_30': '15° × 30°', '15_45': '15° × 45°', '5_30': '5° × 30°',
  '15_36': '15–36°', '18_31': '18–31°', '36_60': '36–60°', '7_3': '7.3°',
}

function formatBeamAngle(codeRaw: unknown, sku: string): string | null {
  if (codeRaw == null) return null
  const code = String(codeRaw)
  if (BEAM_ANGLE_CODES[code]) return BEAM_ANGLE_CODES[code]
  const plain = code.replace(/_degree$/, '')
  if (/^\d+(\.\d+)?$/.test(plain)) return `${plain}°`
  console.warn(`[akeneo-sync] ${sku}: unrecognised beam_angle option '${code}' — add it to BEAM_ANGLE_CODES`)
  return null
}

export function normalise(p: any): Record<string, any> {
  const v = p.values ?? {}

  const dimmingRaw: any = getVal(v, 'dimming_control')
  const dimmingArr: string[] = Array.isArray(dimmingRaw) ? dimmingRaw : dimmingRaw ? [dimmingRaw] : []
  const dimmingMap: Record<string, string> = {
    none: 'none', dali: 'dali', dali2: 'dali', '0_10v': '0_10v', '1_10v': '0_10v',
    pwm: 'pwm', triac: 'triac', casambi: 'casambi', dmx: 'dmx', knx: 'knx',
    matter: 'matter', zigbee: 'zigbee',
  }
  // dali + dali2 both map to 'dali' (and 0_10v + 1_10v to '0_10v'): de-duplicate.
  const dimming_control = [...new Set(dimmingArr.map(d => dimmingMap[String(d).toLowerCase()] ?? null).filter(Boolean))] as string[]

  // Akeneo emits canonical cert codes (e.g. 'c_ce', 'c_cul') that match our
  // Payload select values 1:1 — keep the known ones, log unknowns (don't drop
  // silently; that masked the long-standing 0/224 cert gap).
  const stdRaw: any = getVal(v, 'standards_met')
  const stdArr: string[] = Array.isArray(stdRaw) ? stdRaw : stdRaw ? [stdRaw] : []
  const standards_met = stdArr
    .map(s => String(s).toLowerCase())
    .filter(c => {
      if (CERT_CODES.has(c)) return true
      console.warn(`[akeneo-sync] ${p.identifier}: unknown cert code '${c}' — add it to src/lib/cert-codes.ts`)
      return false
    })

  const ipRaw = getString(v, 'waterproof') ?? ''
  const ipMap: Record<string, string> = {
    non_waterproof: 'non_waterproof', ip20: 'ip20', ip44: 'ip44',
    ip65: 'ip65', ip66: 'ip66', ip67: 'ip67', ip68: 'ip68',
  }

  const opRaw = getString(v, 'operation_mode') ?? ''
  const opMap: Record<string, string> = { cv: 'cv', cc: 'cc', cv_cc: 'cv_cc', 'cv+cc': 'cv_cc' }

  const imgArr: any[] = v.product_image ?? []
  const cleanArr: any[] = v.product_clean_image ?? v.clean_image ?? []

  const priceScope = v.price_retail?.find((x: any) => x.scope === 'envo_nz')?.data ?? []
  const priceNzd = priceScope.find((x: any) => x.currency === 'NZD')?.amount ?? null

  const name =
    getVal(v, 'product_name', 'envo_nz', 'en_US') ??
    getVal(v, 'product_name', 'master_catalogue', 'en_US') ??
    getVal(v, 'product_name') ??
    p.identifier

  return {
    sku:                     p.identifier as string,
    family:                  (p.family ?? null) as string | null,
    series:                  getString(v, 'series'),
    brand:                   'envo',
    categories:              (p.categories ?? []).map((c: string) => ({ code: c })),
    akeneo_synced_at:        new Date().toISOString(),
    name:                    String(name),
    subtitle:                getVal(v, 'subtitle', 'envo_nz', 'en_US') ?? getVal(v, 'subtitle') ?? null,
    short_description:       getString(v, 'short_description'),
    description:             getString(v, 'description'),
    enabled:                 p.enabled ?? true,
    hidden:                  false,
    image_url_fallback:      imgArr[0]?.aws ?? imgArr[0]?._links?.download?.href ?? null,
    clean_image_url_fallback: cleanArr[0]?.aws ?? cleanArr[0]?._links?.download?.href ?? null,
    spec_sheet_url:          (v.spec_sheet?.[0]?.aws ?? v.spec_sheet?.[0]?._links?.download?.href) ?? getString(v, 'datasheet_url'),
    power_w:                 getAmount(v, 'power_rating'),
    output_voltage_v:        getAmount(v, 'output_voltage'),
    input_voltage_min_v:     getAmount(v, 'input_voltage_min'),
    input_voltage_max_v:     getAmount(v, 'input_voltage_max'),
    rated_current_a:         getAmount(v, 'rated_current'),
    number_of_outputs:       getVal(v, 'number_of_output') as number | null,
    operation_mode:          opMap[opRaw.toLowerCase()] ?? null,
    dimming_control,
    length_mm:               getAmount(v, 'length'),
    width_mm:                getAmount(v, 'width'),
    height_mm:               getAmount(v, 'height'),
    weight_kg:               getWeightKg(v, 'weight'),
    waterproof:              ipMap[ipRaw.toLowerCase()] ?? null,
    temp_min_c:              getAmount(v, 'temp_min'),
    temp_max_c:              getAmount(v, 'temp_max'),
    standards_met,
    warranty_years:          getVal(v, 'warranty_period') != null ? parseFloat((getVal(v, 'warranty_period') as any)?.amount ?? getVal(v, 'warranty_period')) : null,
    price_nzd:               priceNzd != null ? parseFloat(priceNzd) : null,
    inventory_type:          getString(v, 'inventory_type'),
    pack_qty:                getVal(v, 'pack_qty') as number | null,
    shipping_lead_days:      getAmount(v, 'shipping_lead_time') ?? (getVal(v, 'shipping_lead_time') != null ? parseInt(String(getVal(v, 'shipping_lead_time'))) || null : null),
    manufacturing_lead_days: getAmount(v, 'manufacturing_lead_time') ?? (getVal(v, 'manufacturing_lead_time') != null ? parseInt(String(getVal(v, 'manufacturing_lead_time'))) || null : null),
    brightness_lm:           getAmount(v, 'led_light_brightness'),
    efficacy_lm_w:           getVal(v, 'efficacy') != null ? parseFloat(String(getVal(v, 'efficacy'))) : null,
    cct_k:                   getVal(v, 'cct_value') != null ? parseFloat(String(getVal(v, 'cct_value'))) : null,
    cri:                     getVal(v, 'cri') != null ? parseFloat(String(getVal(v, 'cri'))) : null,
    beam_angle:              formatBeamAngle(getVal(v, 'beam_angle'), p.identifier),
    lifetime_hrs:            getAmount(v, 'life_time'),
    max_in_series:           getVal(v, 'max_no_series') != null ? parseFloat(String(getVal(v, 'max_no_series'))) : null,
    led_chip_colour:         (() => {
      const raw = getString(v, 'led_chip_colour') ?? ''
      if (raw.includes('warm') || raw.includes('3000') || raw.includes('2700')) return 'warm_white'
      if (raw.includes('neutral') || raw.includes('natural') || raw.includes('4000')) return 'natural_white'
      if (raw.includes('cool') || raw.includes('6000') || raw.includes('7000')) return 'cool_white'
      if (raw.includes('rgbw')) return 'rgbw'
      if (raw.includes('rgb')) return 'rgb'
      if (raw.includes('tunable') || raw.includes('cct')) return 'tunable_white'
      return null
    })(),
    seo_title:               getString(v, 'new_seo_title') ?? getString(v, 'seo_title'),
    seo_description:         getString(v, 'new_seo_meta_description') ?? getString(v, 'seo_meta_description'),
    cc_region_min:           getAmount(v, 'cc_region_min'),
    cc_region_max:           getAmount(v, 'cc_region_max'),
    controller_type:         (() => {
      const raw = getVal(v, 'controller_type')
      const arr: string[] = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
      return arr.length ? arr : null
    })(),
    output_channel:          getString(v, 'output_channel'),
    output_type:             getString(v, 'output_type'),
    module_size:             getVal(v, 'module_size') != null ? parseFloat(String(getVal(v, 'module_size'))) : null,
    switch_no_module:        getVal(v, 'switch_no_module') != null ? parseFloat(String(getVal(v, 'switch_no_module'))) : null,
    switch_operation_method: getString(v, 'switch_operation_method'),
    switch_back_light:       getVal(v, 'switch_back_light') as boolean | null,
    mounting_info:           getString(v, 'mounting_info'),
    finish_colour:           getString(v, 'finish_colour'),
    material:                getString(v, 'material'),
    sensor_type:             (() => {
      const raw = (getString(v, 'sensor_type') ?? '').toLowerCase()
      const map: Record<string, string> = {
        pir: 'pir', microwave: 'microwave', daylight: 'daylight', dual: 'dual',
        'pir+microwave': 'dual', pir_microwave: 'dual',
      }
      return map[raw] ?? null
    })(),
    technology:              getString(v, 'technology'),
    maximum_detection_range: getString(v, 'maximum_detection_range'),
    multiway:                getVal(v, 'multiway') as boolean | null,
    led_pitch:               getAmount(v, 'led_pitch'),
    led_light_power_input:   (() => {
      const raw = getVal(v, 'led_light_power_input')
      const arr: string[] = Array.isArray(raw) ? raw : raw ? [String(raw)] : []
      return arr.length ? arr : null
    })(),
  }
}

/**
 * Fields the sync must NOT overwrite on existing products (spec-only mode,
 * the default for the nightly run):
 * - name / short_description / description / seo_*: the site carries manual
 *   lexicon + spelling corrections that are not yet backported to the PIM —
 *   syncing these would clobber them (audit notes/pim-vs-site-audit-2026-07-31.md).
 * - hidden: admin-owned visibility flag, never synced.
 * - price_nzd: price sync from the new PIM is on hold (2026-11-05).
 * (rated_current_a was protected while the PIM held mA-as-A unit errors on
 * the ENC drivers; those were corrected in the PIM on 2026-07-31.)
 * Full-field updates (--full-fields) are for deliberate one-off runs only.
 */
export const SYNC_PROTECTED_FIELDS = [
  'name', 'short_description', 'description', 'seo_title', 'seo_description',
  'hidden',
  // price_nzd: price updates from the new PIM are on hold until the pricing
  // flow is agreed (2026-11-05); the stored price is kept as-is.
  'price_nzd',
] as const

export function stripProtectedFields(data: Record<string, any>): Record<string, any> {
  const out = { ...data }
  for (const f of SYNC_PROTECTED_FIELDS) delete out[f]
  return out
}

/**
 * Fields the sync writes but that must not count as "a change" when deciding
 * whether a product needs an update: akeneo_synced_at is a timestamp we mint
 * ourselves every run.
 */
const DIFF_IGNORED = new Set(['akeneo_synced_at', 'sku', 'brand'])

function eqField(existing: any, incoming: any): boolean {
  if (existing == null && incoming == null) return true
  // booleans: Payload checkboxes come back false where the PIM has no value
  if (typeof existing === 'boolean' || typeof incoming === 'boolean') {
    return Boolean(existing ?? false) === Boolean(incoming ?? false)
  }
  if (Array.isArray(existing) || Array.isArray(incoming)) {
    const norm = (arr: any) =>
      (Array.isArray(arr) ? arr : arr == null ? [] : [arr])
        .map((x: any) => (x && typeof x === 'object' ? String(x.code ?? JSON.stringify(x)) : String(x)))
        .sort()
    return JSON.stringify(norm(existing)) === JSON.stringify(norm(incoming))
  }
  // numbers survive the DB round-trip as numbers or numeric strings
  const en = Number(existing)
  const inn = Number(incoming)
  if (existing != null && incoming != null && existing !== '' && incoming !== '' &&
      Number.isFinite(en) && Number.isFinite(inn)) {
    return en === inn
  }
  return String(existing ?? '') === String(incoming ?? '')
}

/**
 * Old Akeneo had both 'non_waterproof' and 'ip20'; the new PIM (2026-11-05)
 * merged them into 'ip20'. A stored 'non_waterproof' is the same fact, so it
 * must not count as a change (it would rewrite ~46 products every night).
 */
function sameWaterproof(existing: any, incoming: any): boolean {
  return existing === 'non_waterproof' && incoming === 'ip20'
}

/** Which of `data`'s fields differ from the stored product. */
export function diffProductFields(existing: Record<string, any>, data: Record<string, any>): string[] {
  const changed: string[] = []
  for (const [k, v] of Object.entries(data)) {
    if (DIFF_IGNORED.has(k)) continue
    if (k === 'waterproof' && sameWaterproof(existing[k], v)) continue
    if (!eqField(existing[k], v)) changed.push(k)
  }
  return changed
}

export async function upsertProduct(
  payload: PayloadInstance,
  data: Record<string, any>,
  opts: { specOnly?: boolean } = {},
): Promise<{ status: 'created' | 'updated' | 'unchanged' | 'skipped_locked' | 'error'; error?: string }> {
  const existing = await payload.find({
    collection: 'products',
    where: { sku: { equals: data.sku } },
    limit: 1,
  })
  if (existing.docs.length > 0) {
    // sync_locked = editor owns this product fully — the sync must not touch it
    // (semantics documented on the Products collection field).
    if ((existing.docs[0] as any).sync_locked) return { status: 'skipped_locked' }
    const updateData = opts.specOnly ? stripProtectedFields(data) : data
    if (diffProductFields(existing.docs[0] as any, updateData).length === 0) return { status: 'unchanged' }
    await payload.update({ collection: 'products', id: existing.docs[0].id, data: updateData as any })
    return { status: 'updated' }
  }
  await payload.create({ collection: 'products', data: data as any })
  return { status: 'created' }
}

export async function disableProduct(
  payload: PayloadInstance,
  sku: string,
): Promise<{ status: 'disabled' | 'not_found' | 'error'; error?: string }> {
  const existing = await payload.find({
    collection: 'products',
    where: { sku: { equals: sku } },
    limit: 1,
  })
  if (!existing.docs.length) return { status: 'not_found' }
  await payload.update({ collection: 'products', id: existing.docs[0].id, data: { enabled: false } as any })
  return { status: 'disabled' }
}
