// Write tools for the Autotask catalog: products, services and service bundles.
//
// Each tool's schema is also its allowlist: catalogFields() refuses any argument
// the schema doesn't offer, so a read-only field (periodType on update, markupRate)
// gives a clear error instead of being dropped or silently ignored by Autotask.

import type { McpTool } from './tool.handler.js';

type Properties = Record<string, Record<string, any>>;

const RETIRE = 'Set false to retire it: Autotask has no delete for this record.';
const CONTRACT_PRICES =
  'Autotask does not document whether a catalog price or cost change affects contracts and quotes that already use this item, so confirm price changes with the user first.';
const UPDATE_RESULT =
  'Send only the fields to change. Returns the old and new value of each changed field, and lists any field Autotask did not apply. If read-back fails, returns verified: false with the requested values and the read-back error.';
const COST = 'Cost per unit. Autotask may ignore it if the API user cannot see costs.';
const CREATE_ONCE =
  'Search first to avoid duplicates. If a create times out or fails with a network error, search again before retrying: the record may exist.';
const PERIOD_TYPE = (entity: string) =>
  `Billing period picklist ID (e.g. monthly). Look it up with autotask_get_field_info, entityType "${entity}", fieldName "periodType".`;
const RECURRING_CODE =
  'Billing code ID. Must be an active recurring contract service code (autotask_search_billing_codes with useType 5).';

const SERVICE_FIELDS: Properties = {
  name: { type: 'string', maxLength: 150 },
  description: { type: 'string', maxLength: 400 },
  unitPrice: { type: 'number', description: 'Price per unit. May be negative (discount).' },
  unitCost: { type: 'number', description: COST },
  billingCodeID: { type: 'number', description: RECURRING_CODE },
  isActive: { type: 'boolean', description: RETIRE },
  invoiceDescription: { type: 'string', maxLength: 1000, description: 'Text shown on invoices' },
  vendorCompanyID: { type: 'number', description: 'Company ID of the vendor' },
  serviceLevelAgreementID: { type: 'number', description: 'SLA picklist ID' },
  sku: { type: 'string', maxLength: 50 },
  catalogNumberPartNumber: { type: 'string', maxLength: 50 },
  manufacturerServiceProvider: { type: 'string', maxLength: 100 },
  manufacturerServiceProviderProductNumber: { type: 'string', maxLength: 50 },
  internalID: { type: 'string', maxLength: 50 },
  externalID: { type: 'string', maxLength: 50 },
  url: { type: 'string', maxLength: 500 },
};

// Bundle unitCost is calculated by Autotask from the services in the bundle.
const { unitCost: _unitCost, vendorCompanyID: _vendorCompanyID, ...SHARED_WITH_BUNDLE } = SERVICE_FIELDS;
const BUNDLE_FIELDS: Properties = {
  ...SHARED_WITH_BUNDLE,
  name: { type: 'string', maxLength: 150, description: 'Must be unique among service bundles' },
  description: { type: 'string', maxLength: 200 },
  isActive: { type: 'boolean', description: 'Whether the bundle can be used' },
  unitDiscount: { type: 'number', description: 'Discount amount per unit' },
  percentageDiscount: { type: 'number', description: 'Discount percentage' },
};

const PRODUCT_FIELDS: Properties = {
  name: { type: 'string', maxLength: 1000 },
  description: { type: 'string', maxLength: 8000 },
  chargeBillingCodeID: {
    type: 'number',
    description: 'Billing code ID used when the product is charged. Find it with autotask_search_billing_codes, or copy it from a similar product.',
  },
  unitPrice: { type: 'number', description: 'Price per unit' },
  unitCost: { type: 'number', description: COST },
  msrp: { type: 'number', description: 'Manufacturer suggested retail price' },
  isActive: { type: 'boolean', description: RETIRE },
  isSerialized: { type: 'boolean', description: 'Track by serial number. Cannot be changed while the product has inventory.' },
  periodType: { type: 'number', description: PERIOD_TYPE('Products') },
  productCategory: { type: 'number', description: 'Product category picklist ID' },
  defaultInstalledProductCategoryID: { type: 'number', description: 'Configuration item category ID' },
  defaultVendorID: { type: 'number', description: 'Company ID of the default vendor' },
  vendorProductNumber: { type: 'string', maxLength: 50 },
  manufacturerName: { type: 'string', maxLength: 100 },
  manufacturerProductName: { type: 'string', maxLength: 50 },
  sku: { type: 'string', maxLength: 50 },
  internalProductID: { type: 'string', maxLength: 50 },
  externalProductID: { type: 'string', maxLength: 50 },
  link: { type: 'string', maxLength: 500 },
  doesNotRequireProcurement: { type: 'boolean' },
  isEligibleForRma: { type: 'boolean' },
};

const id = (description: string) => ({ type: 'number', description });
const BUNDLE_ID = { serviceBundleId: id('Service bundle ID') };

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const updating = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

const destructive = (title: string) => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

const tool = (name: string, description: string, properties: Properties, required: string[], annotations?: McpTool['annotations']): McpTool => ({
  name,
  description,
  ...(annotations ? { annotations } : {}),
  inputSchema: { type: 'object', properties, required },
});

export const CATALOG_WRITE_TOOLS: McpTool[] = [
  tool(
    'autotask_create_product',
    'Create a product in the Autotask catalog. isActive defaults to true and isSerialized to false. ' + CREATE_ONCE,
    PRODUCT_FIELDS,
    ['name', 'chargeBillingCodeID'],
    additive
  ),
  tool(
    'autotask_update_product',
    `Update or retire a catalog product. ${UPDATE_RESULT} ${CONTRACT_PRICES}`,
    { productId: id('Product ID to update'), ...PRODUCT_FIELDS },
    ['productId'],
    updating
  ),
  tool(
    'autotask_create_service',
    'Create a recurring service in the Autotask catalog (not a service call). periodType cannot be changed later. ' + CREATE_ONCE,
    { ...SERVICE_FIELDS, periodType: { type: 'number', description: PERIOD_TYPE('Services') } },
    ['name', 'unitPrice', 'periodType', 'billingCodeID'],
    additive
  ),
  tool(
    'autotask_update_service',
    `Update or retire a recurring service in the catalog (not a service call). ${UPDATE_RESULT} ${CONTRACT_PRICES}`,
    { serviceId: id('Service ID to update'), ...SERVICE_FIELDS },
    ['serviceId'],
    updating
  ),
  tool(
    'autotask_create_service_bundle',
    'Create a service bundle. It starts empty and cannot be used on contracts or quotes until services are added with autotask_create_service_bundle_service. periodType cannot be changed later. ' + CREATE_ONCE,
    { ...BUNDLE_FIELDS, periodType: { type: 'number', description: PERIOD_TYPE('ServiceBundles') } },
    ['name', 'periodType', 'billingCodeID'],
    additive
  ),
  tool(
    'autotask_update_service_bundle',
    `Update a service bundle's own fields. To change which services it contains, use the service_bundle_service tools. ${UPDATE_RESULT} ${CONTRACT_PRICES}`,
    { serviceBundleId: id('Service bundle ID to update'), ...BUNDLE_FIELDS },
    ['serviceBundleId'],
    updating
  ),
  tool(
    'autotask_delete_service_bundle',
    '⚠ DESTRUCTIVE — IRREVERSIBLE. Permanently deletes a service bundle (the services in it are kept). ' +
      'Autotask refuses if the bundle is on a contract or quote; set isActive false instead. Confirm with the user before invoking.',
    BUNDLE_ID,
    ['serviceBundleId'],
    destructive('Delete service bundle (irreversible)')
  ),
  tool(
    'autotask_search_service_bundle_services',
    'List the services contained in a service bundle. Each row has the serviceID and the row id needed to remove it.',
    { ...BUNDLE_ID, pageSize: { type: 'number', description: 'Number of results to return (default: 100, max: 500)', minimum: 1, maximum: 500 } },
    ['serviceBundleId'],
    readOnly
  ),
  tool(
    'autotask_create_service_bundle_service',
    'Add an existing catalog service to a service bundle. A service can be in a bundle only once. The bundle price may be recalculated.',
    { ...BUNDLE_ID, serviceId: id('Catalog service ID to add') },
    ['serviceBundleId', 'serviceId'],
    additive
  ),
  tool(
    'autotask_delete_service_bundle_service',
    '⚠ DESTRUCTIVE. Removes a service from a service bundle (the catalog service itself is kept). ' +
      'The bundle price may be recalculated. Autotask refuses to remove the last service. Confirm with the user before invoking.',
    {
      ...BUNDLE_ID,
      serviceBundleServiceId: id('Row id from autotask_search_service_bundle_services (not the serviceID)'),
    },
    ['serviceBundleId', 'serviceBundleServiceId'],
    destructive('Remove service from bundle')
  ),
  tool(
    'autotask_search_billing_codes',
    'Search billing codes (allocation codes), needed as billingCodeID or chargeBillingCodeID when creating catalog items.',
    {
      searchTerm: { type: 'string', description: 'Search term for billing code name' },
      useType: {
        type: 'number',
        description: 'Kind of code. 5 = recurring contract service, for services and bundles. Other values: autotask_get_field_info, entityType "BillingCodes", fieldName "useType".',
      },
      isActive: { type: 'boolean', description: 'Default true' },
      pageSize: { type: 'number', description: 'Number of results to return (default: 100, max: 500)', minimum: 1, maximum: 500 },
    },
    [],
    readOnly
  ),
];

/**
 * Clients sometimes send "25" for 25 or "true" for true. Convert those, so the
 * value sent is the value the read-back is compared with, and refuse the rest.
 */
function coerce(key: string, value: unknown, type: string): unknown {
  if (value === null || typeof value === type) return value;
  if (type === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  if (type === 'string' && typeof value === 'number') return String(value);
  throw new Error(`${key} must be a ${type}.`);
}

/**
 * The record fields in a create/update call, checked against the tool's own
 * schema. `idArg` names the argument that holds the record ID, if any.
 */
export function catalogFields(toolName: string, args: Record<string, any>, idArg?: string): Record<string, any> {
  const schema = CATALOG_WRITE_TOOLS.find(t => t.name === toolName)!.inputSchema;
  const fields: Record<string, any> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === idArg || value === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
      throw new Error(`${toolName} cannot set "${key}": it is not a writable field for this operation.`);
    }
    fields[key] = coerce(key, value, schema.properties[key].type);
  }
  if (idArg) {
    if (Object.keys(fields).length === 0) throw new Error(`${toolName} needs at least one field to change.`);
    return fields;
  }
  const missing = (schema.required ?? []).filter(key => {
    const value = fields[key];
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  });
  if (missing.length > 0) throw new Error(`${toolName} is missing required fields: ${missing.join(', ')}.`);
  return fields;
}

/** A positive integer record ID, or an error naming the argument. */
export function requireId(args: Record<string, any>, key: string): number {
  const value = args[key];
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${key} is required and must be a positive integer.`);
  }
  return parsed;
}
