const { finish, runBatches, mapRows } = require('./cooperative');
function* withBusiness(data) {
   if (!Array.isArray(data)) return data;
   const names = require('./auditContext').storage.getStore()?.billingEntityNames;
   return yield* mapRows(data, row => row && Object.hasOwn(row, 'billing_entity_id') ? {
      ...row,
      billing_entity_name: names?.[row.billing_entity_id] || (row.billing_entity_id ? `Business ${row.billing_entity_id}` : 'Needs business assignment')
   } : row);
}
/**
 *  Format data for Mui Grid
 * @param {*} data  - Array of objects
 * @returns  - Object with columns and rows for Mui Grid
 */
function* gridSteps(data) {
   data = yield* withBusiness(data);
   // Defense in depth: a caller occasionally passes through an undefined/null
   // row (e.g. a lookup by id that found nothing) instead of pre-checking
   // first. `data[0]` on undefined/null throws a TypeError; tolerate it the
   // same way an empty array already falls through to an empty grid below.
   if (!data) return { columns: [], rows: [] };
   if (data[0]) {
      const headers = Object.keys(data[0]);

      const columns = headers.map((header, i) => ({
         field: header,
         id: i,
         headerName: header.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase())
      }));

      const rows = yield* mapRows(data, (rowData, i) => {
         const row = {};
         headers.forEach(header => {
            row.id = i;
            row[header] = rowData[header];
         });
         return row;
      });

      return { columns, rows };
   }
   return { columns: [], rows: [] };
};

/**
 * Filter the grid by column name
 * @param {*} data - [], array of data
 * @param {*} columns - [array of strings], columns to filter by
 * @returns {} - {columns: [], rows: []}, object with columns and rows for Mui Grid
 */
const filterGridByColumnName = (data, columns) => {
   const filteredColumns = data.columns.filter(col => columns.includes(col.field) || ['billing_entity_id','billing_entity_name'].includes(col.field));

   const filteredRows = data.rows.map(row => {
      return filteredColumns.reduce(
         (acc, col) => {
            acc[col.field] = row[col.field];
            return acc;
         },
         // Initialize with the 'id' field
         { id: row.id }
      );
   });

   return {
      columns: filteredColumns,
      rows: filteredRows
   };
};

/**
 * Create the row and column data for a tree grid
 * @param {*} data
 * @param {*} rowID
 * @param {*} parentProperty
 * @returns
 */
function* treeSteps(data, rowID, parentProperty) {
   data = yield* withBusiness(data);
   if (!data.length) return { rows: [], columns: [] };
   if (!rowID.length || !parentProperty.length) throw new Error('Property is required for tree grid.');

   // Generate rows
   const map = new Map();
   let n = 0;
   for (const item of data) {
      if (++n % 128 === 0) yield;
      map.set(item[rowID], { ...item, children: [] });
   }

   const rootItem = [];
   for (const item of map.values()) {
      if (++n % 128 === 0) yield;
      const parentKey = item[parentProperty];
      if (parentKey) {
         const parentItem = map.get(parentKey);
         if (parentItem) {
            parentItem.children.push(item);
         } else {
            // Orphan: the row points to a parent that no longer exists in this
            // dataset (e.g. a retainer whose parent_retainer_id references a
            // deleted parent row). Promote it to a root row instead of silently
            // dropping it — otherwise the customer profile under-reports
            // (an orphaned retainer/invoice/job would vanish from the grid
            // entirely even though it still exists in the DB and counts toward
            // the customer's real balance).
            rootItem.push(item);
         }
      } else {
         rootItem.push(item);
      }
   }

   // Generate columns
   const firstParentObject = data[0];
   const columns = Object.keys(firstParentObject)
      .filter(key => key !== 'children')
      .map(key => ({
         field: key,
         headerName: key.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase()),
         width: 150
      }));

   return {
      rows: rootItem,
      columns: columns
   };
};

const createGrid = data => finish(gridSteps(data));
const readGrid = data => runBatches(gridSteps(data));
const generateTreeGridData = (...args) => finish(treeSteps(...args));
const readTreeGrid = (...args) => runBatches(treeSteps(...args));

module.exports = { createGrid, readGrid, filterGridByColumnName, generateTreeGridData, readTreeGrid };
