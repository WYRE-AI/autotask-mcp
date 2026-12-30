---
title: Tools Reference
description: Reference for commonly used tools in the Autotask MCP Server.
---

The Autotask MCP Server provides 124 tools. This reference lists commonly used tools by entity type.

## Connection

| Tool | Description |
|------|-------------|
| `autotask_test_connection` | Test the connection to the Autotask API |

## Companies

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_companies` | Search for companies | `searchTerm`, `isActive`, `page`, `pageSize` |
| `autotask_get_company` | Get one company by ID with all fields and picklist labels (classification, type) | `companyID` |
| `autotask_create_company` | Create a new company | `companyName` (required), `phone`, `companyType` |
| `autotask_update_company` | Update a company | `id` (required), any updatable field |

## Contacts

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_contacts` | Search for contacts | `searchTerm`, `companyID`, `isActive` |
| `autotask_create_contact` | Create a new contact under its company (`POST /Companies/{companyID}/Contacts`) | `firstName`, `lastName`, `companyID` (required), `isActive` (optional, defaults to true) |

## Tickets

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_tickets` | Search for tickets | `searchTerm`, `companyID`, `status`, `priority`, `queueID`, `assignedResourceID` |
| `autotask_get_ticket_details` | Get one ticket: description, status/priority/queue, company, contact, assignee, dates, linked configuration item, resolution, custom fields (UDFs) and recent notes, then the full ticket record as JSON | `ticketID` (required), `fullDetails` (untruncated description/resolution and all UDFs) |
| `autotask_create_ticket` | Create a new ticket | `title`, `companyID` (required), `priority`, `status`, `queueID`, `description` |
| `autotask_update_ticket` | Update a ticket; only provided fields change. `serviceLevelAgreementID: null` removes the SLA so Autotask stops recomputing the due date | `ticketId` (required), `status`, `priority`, `assignedResourceID`, `assignedResourceRoleID`/`assignedResourceRoleName`, `dueDateTime`, `serviceLevelAgreementID` |
| `autotask_revert_ticket_update` | Restore ticket fields from a change receipt after checking for conflicts. The check and write are not atomic, so a change between them can be overwritten. Assignment resource and role must be restored together. | `ticketId`, `restore`, `expect` (required), `receiptId` (optional) |

## Time Entries

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_create_time_entry` | Log time against a ticket | `ticketID` (required), `hoursWorked` (required), `summaryNotes`, `internalNotes`, `dateWorked`, `resourceID` |
| `autotask_search_time_entries` | Search time entries. Each entry includes `summaryNotes` and `internalNotes` | `resourceId`, `ticketId`, `taskId`, `dateWorkedAfter`, `dateWorkedBefore`, `approvalStatus`, `billable` |

## Projects

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_projects` | Search for projects | `searchTerm`, `companyID`, `status` |
| `autotask_create_project` | Create a new project | `projectName`, `companyID` (required), `startDate` |

## Resources

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_resources` | Search for resources/technicians | `searchTerm`, `isActive` |

## Ticket Notes

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_get_ticket_note` | Get a specific ticket note | `ticketId`, `noteId` (both required) |
| `autotask_search_ticket_notes` | Search notes on a ticket (plain text only; empty notes are flagged `contentMayBeInlineOnly: true`) | `ticketId` (required) |
| `autotask_create_ticket_note` | Add a note to a ticket | `ticketId`, `title`, `description` (all required) |

## Project Notes

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_get_project_note` | Get a specific project note | `projectId`, `noteId` (both required) |
| `autotask_search_project_notes` | Search notes on a project | `projectId` (required) |
| `autotask_create_project_note` | Add a note to a project | `projectId`, `title`, `description` (all required) |

## Company Notes

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_get_company_note` | Get a specific company note | `companyId`, `noteId` (both required) |
| `autotask_search_company_notes` | Search notes on a company | `companyId` (required) |
| `autotask_create_company_note` | Add a note to a company | `companyID`, `description`, `actionType`, `assignedResourceID` (required); `title`, `startDateTime`, `endDateTime` (`startDateTime` defaults to now; `endDateTime` defaults to `startDateTime`) |

## Attachments

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_get_ticket_attachment` | Get a ticket attachment | `ticketId`, `attachmentId` (both required) |
| `autotask_search_ticket_attachments` | Search attachments on a ticket | `ticketId` (required) |
| `autotask_get_ticket_note_attachment` | Get a file uploaded as an attachment to a ticket note (inline pasted images are not retrievable) | `ticketNoteId`, `attachmentId` (both required) |
| `autotask_search_ticket_note_attachments` | Search attachments on a ticket note | `ticketNoteId` (required) |

## Financial

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_get_expense_report` | Get an expense report | `id` (required) |
| `autotask_search_expense_reports` | Search expense reports | `submitterID` |
| `autotask_create_expense_report` | Create an expense report | `name`, `submitterID` (required) |
| `autotask_get_quote` | Get a quote | `id` (required) |
| `autotask_search_quotes` | Search quotes | `companyID` |
| `autotask_create_quote` | Create a quote | `name`, `companyID` (required) |
| `autotask_update_opportunity` | Update an opportunity | `opportunityId` (required), plus any field in the tool schema (stage, status, per-period revenue/cost, UDFs, …) |
| `autotask_search_contracts` | Search contracts | `companyID` |
| `autotask_search_invoices` | Search invoices | `companyID` |

## Products, Services, and Bundles

Update tools return the old and new value of each field that changed and list fields Autotask did not apply. If the update is saved but read-back fails, they return `verified: false` with the previous values, the requested values, and the read-back error instead of new values. Autotask has no delete for products and services; retire them with `isActive: false`.

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_create_product` | Create a product | `name`, `chargeBillingCodeID` (required) |
| `autotask_update_product` | Update or retire a product | `productId` (required), plus fields to change |
| `autotask_create_service` | Create a recurring service | `name`, `unitPrice`, `periodType`, `billingCodeID` (required) |
| `autotask_update_service` | Update or retire a service | `serviceId` (required), plus fields to change |
| `autotask_create_service_bundle` | Create an empty service bundle | `name`, `periodType`, `billingCodeID` (required) |
| `autotask_update_service_bundle` | Update a service bundle | `serviceBundleId` (required), plus fields to change |
| `autotask_delete_service_bundle` | Delete a bundle that is not on a contract or quote | `serviceBundleId` (required) |
| `autotask_search_service_bundle_services` | List the services in a bundle | `serviceBundleId` (required) |
| `autotask_create_service_bundle_service` | Add a service to a bundle | `serviceBundleId`, `serviceId` (required) |
| `autotask_delete_service_bundle_service` | Remove a service from a bundle | `serviceBundleId`, `serviceBundleServiceId` (required) |
| `autotask_search_billing_codes` | Search billing codes | `searchTerm`, `useType` |

## Configuration Items

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_configuration_items` | Search configuration items | `searchTerm`, `companyID` |

## Tasks

| Tool | Description | Key Parameters |
|------|-------------|----------------|
| `autotask_search_tasks` | Search project tasks | `projectID`, `assignedResourceID` |
| `autotask_create_task` | Create a project task. An assigned resource also needs a role: pass `assignedResourceRoleID` or `assignedResourceRoleName`, or omit both to use the resource's only active role | `title`, `projectID`, `status` (required), `phaseID`, `assignedResourceID`, `assignedResourceRoleID`, `assignedResourceRoleName`, `startDateTime`, `endDateTime` |
| `autotask_update_task` | Update a project task; only provided fields change. `projectID` is read from the task when omitted | `taskId` (required), `status`, `assignedResourceID`, `assignedResourceRoleID`/`assignedResourceRoleName`, `endDateTime`, `startDateTime`, `phaseID`, `title`, `description` |

## Picklist Discovery

| Tool | Description |
|------|-------------|
| `autotask_list_queues` | List all available ticket queues |
| `autotask_list_ticket_statuses` | List all ticket status values |
| `autotask_list_ticket_priorities` | List all ticket priority levels |
| `autotask_get_field_info` | Get field definitions for any entity type |

## Response Format

All search tools return a compact response format:

```json
{
  "summary": "Found N items (showing X-Y)",
  "items": [...],
  "total": N,
  "page": 1,
  "pageSize": 25
}
```

Each item includes an `_enhanced` field with resolved human-readable names for company and resource IDs.
