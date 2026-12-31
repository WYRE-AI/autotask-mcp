// Entity names from Autotask's REST API resources overview:
// https://www.autotask.net/DeveloperHelp/Content/APIs/REST/Entities/_EntitiesOverview.htm
// Child entities use the same /{Entity}/entityInformation/fields route as
// top-level entities; the parent-scoped routes are for creating, updating and
// deleting child records.
const FIELD_INFO_ENTITIES = [
  'ActionTypes', 'AdditionalInvoiceFieldValues', 'Appointments', 'ArticleAttachments',
  'ArticleConfigurationItemCategoryAssociations', 'ArticleNotes', 'ArticlePlainTextContent',
  'ArticleTagAssociations', 'ArticleTicketAssociations', 'ArticleToArticleAssociations',
  'ArticleToDocumentAssociations', 'AttachmentInfo', 'BillingCodes', 'BillingItemApprovalLevels',
  'BillingItems', 'ChangeOrderCharges', 'ChangeRequestLinks', 'ChecklistLibraries',
  'ChecklistLibraryChecklistItems', 'ClassificationIcons', 'ClientPortalUsers', 'ComanagedAssociations',
  'Companies', 'CompanyAlerts', 'CompanyAttachments', 'CompanyCategories', 'CompanyLocations',
  'CompanyNoteAttachments', 'CompanyNotes', 'CompanySiteConfigurations', 'CompanyTeams', 'CompanyToDos',
  'CompanyWebhookExcludedResources', 'CompanyWebhookField', 'CompanyWebhookUdfFields', 'CompanyWebhooks',
  'ConfigurationItemAttachments', 'ConfigurationItemBillingProductAssociations',
  'ConfigurationItemCategories', 'ConfigurationItemCategoryUdfAssociations', 'ConfigurationItemDnsRecords',
  'ConfigurationItemExts', 'ConfigurationItemNoteAttachments', 'ConfigurationItemNotes',
  'ConfigurationItemRelatedItems', 'ConfigurationItemSslSubjectAlternativeName', 'ConfigurationItemTypes',
  'ConfigurationItemWebhookExcludedResources', 'ConfigurationItemWebhookFields',
  'ConfigurationItemWebhookUdfFields', 'ConfigurationItemWebhooks', 'ConfigurationItems',
  'ContactBillingProductAssociations', 'ContactGroupContacts', 'ContactGroups', 'ContactWebhook',
  'ContactWebhookExcludedResource', 'ContactWebhookField', 'ContactWebhookUdfField', 'Contacts',
  'ContractBillingRules', 'ContractBlockHourFactors', 'ContractBlocks', 'ContractCharges',
  'ContractExclusionBillingCodes', 'ContractExclusionRoles', 'ContractExclusionSetExcludedRoles',
  'ContractExclusionSetExcludedWorkTypes', 'ContractExclusionSets', 'ContractMilestones',
  'ContractNoteAttachments', 'ContractNotes', 'ContractRates', 'ContractRetainers', 'ContractRoleCosts',
  'ContractServiceAdjustments', 'ContractServiceBundleAdjustments', 'ContractServiceBundleUnits',
  'ContractServiceBundles', 'ContractServiceUnits', 'ContractServices', 'ContractTicketPurchases',
  'Contracts', 'Countries', 'Currencies', 'DeletedTaskActivityLogs', 'DeletedTicketActivityLogs',
  'DeletedTicketLogs', 'Departments', 'DocumentAttachments', 'DocumentCategories', 'DocumentChecklistItems',
  'DocumentChecklistLibraries', 'DocumentConfigurationItemAssociations',
  'DocumentConfigurationItemCategoryAssociations', 'DocumentNotes', 'DocumentTagAssociations',
  'DocumentTicketAssociations', 'DocumentToArticleAssociations', 'Documents', 'DomainRegistrars',
  'ExpenseItemAttachment', 'ExpenseItems', 'ExpenseReportAttachments', 'ExpenseReports', 'HolidaySets',
  'Holidays', 'InternalLocationWithBusinessHours', 'InternalLocations', 'InventoryItemSerialNumbers',
  'InventoryItems', 'InventoryLocations', 'InventoryProducts', 'InventoryStockedItems', 'InventoryTransfers',
  'InvoiceTemplates', 'Invoices', 'KnowledgeBaseArticles', 'KnowledgeBaseCategories', 'Modules',
  'NotificationHistory', 'Opportunities', 'OpportunityAttachments', 'OpportunityCategories',
  'OrganizationalLevel1', 'OrganizationalLevel2', 'OrganizationalLevelAssociations', 'OrganizatonalResources',
  'PaymentTerms', 'Phases', 'PriceListMaterialCodes', 'PriceListProductTiers', 'PriceListProducts',
  'PriceListRoles', 'PriceListServiceBundles', 'PriceListServices', 'PriceListWorkTypeModifiers',
  'ProductNotes', 'ProductTiers', 'ProductVendors', 'Products', 'ProjectAttachments', 'ProjectCharges',
  'ProjectNoteAttachments', 'ProjectNotes', 'Projects', 'PurchaseApprovals', 'PurchaseOrderItemReceiving',
  'PurchaseOrderItems', 'PurchaseOrders', 'QuoteItems', 'QuoteLocations', 'QuoteTemplates', 'Quotes',
  'ResourceAttachments', 'ResourceDailyAvailabilities', 'ResourceRoleDepartments', 'ResourceRoleQueues',
  'ResourceRoles', 'ResourceServiceDeskRoles', 'ResourceSkills', 'ResourceTimeOffAdditional',
  'ResourceTimeOffApprovers', 'ResourceTimeOffBalances', 'Resources', 'Roles', 'SalesOrderAttachments',
  'SalesOrders', 'ServiceBundleServices', 'ServiceBundles', 'ServiceCallTaskResources', 'ServiceCallTasks',
  'ServiceCallTicketResources', 'ServiceCallTickets', 'ServiceCalls', 'ServiceLevelAgreementResults',
  'Services', 'ShippingTypes', 'Skills', 'SubscriptionPeriods', 'Subscriptions', 'SurveyResults', 'Surveys',
  'TagAliases', 'TagGroups', 'Tags', 'TaskAttachments', 'TaskNoteAttachments', 'TaskNotes',
  'TaskPredecessors', 'TaskSecondaryResources', 'Tasks', 'TaxCategories', 'TaxRegions', 'Taxes',
  'TicketAdditionalConfigurationItems', 'TicketAdditionalContacts', 'TicketAttachments', 'TicketCategories',
  'TicketCategoryFieldDefaults', 'TicketChangeRequestApprovals', 'TicketCharges', 'TicketChecklistItems',
  'TicketChecklistLibraries', 'TicketHistory', 'TicketNoteAttachments', 'TicketNoteWebhookExcludedResources',
  'TicketNoteWebhookFields', 'TicketNoteWebhooks', 'TicketNotes', 'TicketRmaCredits',
  'TicketSecondaryResources', 'TicketTagAssociations', 'TicketWebhookExcludedResources',
  'TicketWebhookFields', 'TicketWebhookUdfFields', 'TicketWebhooks', 'Tickets', 'TimeEntries',
  'TimeEntryAttachments', 'TimeOffRequests', 'UserDefinedFieldDefinitions', 'UserDefinedFieldListItems',
  'Version', 'WebhookEventErrorLogs', 'WorkTypeModifiers',
];

const aliases = new Map<string, string>();

for (const entity of FIELD_INFO_ENTITIES) {
  let singular = entity;
  if (entity === 'TagAliases') singular = 'TagAlias';
  else if (entity.endsWith('ies')) singular = entity.slice(0, -3) + 'y';
  else if (entity === 'Taxes') singular = 'Tax';
  else if (entity.endsWith('s') && !entity.endsWith('ss')) singular = entity.slice(0, -1);
  aliases.set(singular.toLowerCase(), entity);
}
for (const entity of FIELD_INFO_ENTITIES) {
  if (/^ContactWebhook/.test(entity)) {
    aliases.set((entity + 's').toLowerCase(), entity);
  }
}
for (const entity of FIELD_INFO_ENTITIES) {
  aliases.set(entity.toLowerCase(), entity);
}

// Autotask has no ProjectTasks or ProjectPhases entity. Project tasks and
// phases are Tasks and Phases, both children of Projects.
for (const alias of ['projecttask', 'projecttasks']) aliases.set(alias, 'Tasks');
for (const alias of ['projectphase', 'projectphases']) aliases.set(alias, 'Phases');

/**
 * Resolve a caller's entity name to the Autotask REST path used for field info.
 * Known names may be singular or plural, in any case, and may contain spaces,
 * underscores or hyphens. Unrecognized names are returned unchanged.
 */
export function resolveFieldInfoEntity(input: string): string {
  const key = input.trim().toLowerCase();
  return aliases.get(key) ?? aliases.get(key.replace(/[\s_-]+/g, '')) ?? input;
}
