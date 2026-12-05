# Shared grid

This package contains a Tabulator-backed grid, its styles, and the metadata
contract for host-managed rows and saved views. It uses Apache 2.0 for the
grid and the included MIT notice for the Tabulator 6.7.1 browser assets.

Run the build and contract tests from this directory.

    npm run build
    npm test

Browser hosts load the generated Tabulator and grid scripts and styles from
`dist/`. The optional `dist/grid-theme.css` supplies neutral light and dark
sheet tokens for hosts without their own theme. Set `data-theme="dark"` on
the document root to enable the dark tokens.

Saved views use a backward-compatible layout schema: existing views without
`schemaVersion` keep their original columns, sort, group and single filter.
Schema 2 additionally carries up to ten declared per-column `headerFilters`
and a search term. The server validates those fields against the host's
`defineGridTable({headerFilters})` declaration and rejects an older client
overwriting a schema-2 view or resume layout. Product servers keep per-owner
view documents; the package supplies validation and the host-neutral engine.

## Sheet API

ES modules call `createSheet(document, options)` from the root export;
classic browser consumers call `DilliGrid.createSheet(document, options)`.
Both use the same core as `createDilliGrid` with `sheetContract: true`. The
instance retains `mount(assetsPromiseOrLoader)`, `render(rowsBySection, state)`,
`destroy()`, `active()`, `failed()`, `flush()` and `diagnostics()`. The host
continues to supply `table`, `columns`, `sections`, `groups`, `scopes`,
`transport` or same-origin `path`, and `defaultView` from their adapter. There is no package runtime fetch beyond the
host's explicitly configured metadata transport.

Sheet mode enables one selected cell range, copy, per-column header filters,
search over visible projected values, up to three sort keys, grouping, and a
frozen row number plus one identity column on a 390 px phone. The identity
column is capped at 116 px on phones; the row number uses 44 px. Hosts declare
`headerFilters: [{key,kind,values?}]` with `kind` text, number, date or choice;
choice values need a finite allowlist. The server's `defineGridTable` spec must
declare the same list. Filters combine with existing `builtinFilters`; a
saved filter whose declaration is removed fails closed. Host row projection
and `canReadColumn(key)` decide which columns can be shown or searched; when
that callback is provided, only an explicit `true` grants read access. The
identity column must remain readable. App data remains product-owned.
`groupTotalColumns` names numeric columns to sum in group headers; the label
states that totals cover shown rows, and rows marked as totals are excluded.
If any shown data row lacks a valid value, the group omits that total.

Copy selects only visible, permitted cells. It omits Tabulator group and
calculation rows and host rows marked `total: true`, `calculation: true`,
`kind: 'total'`, or `kind: 'calculation'`. Pasting requires a selected target
range with exactly the clipboard block's shape and is limited to 5,000 cells
and 64 KB. No Tabulator paste action or direct cell write is enabled. To
enable it, the host provides every `hostEditor` hook below:

| Hook | Contract |
|---|---|
| `writeEnabled()` | Product write gate, checked before the block. |
| `canEdit(row,key)` | Per-row and per-column permission, checked for every destination cell. |
| `validatePaste(row,key,value)` | Synchronous product validation; returns the accepted value or throws. The package parses money to integer cents first and rejects a non-integer result afterwards. |
| `commitPaste(changes)` | One atomic product transaction for the entire validated block; returns `{undoToken}`. It must recheck current write gates and permissions before commit. |
| `undoPaste(token)` | Recheck the product write gate, permissions, and host revision, then atomically reverse exactly the accepted block. Return `true` or `{ok:true}` on confirmation; reject or return any other value for stale or failed undo. One Ctrl+Z calls this once. |

The host keeps its existing `activate(row,key,cellElement)` editor for direct
edits. Sheet mode checks `writeEnabled()` and `canEdit()` before activation.
Opening that editor, changing a custom field, or rendering changed pasted cells
invalidates the package's pending paste undo. The host must also guard the
undo token against later writes that the package cannot observe.
Without the complete paste adapter, paste shows a visible unavailable
message and makes no write. A stale/unavailable row state has visible text and
an optional Retry button through `retryRows()`. Mount failure also presents a
Retry action. Pass an asset loader function to `mount` or provide `reloadAssets()`
so Retry starts a fresh asset load after failure; rows supplied before the
failure appear after a successful retry. `--rs-*` colors use opaque generated
surfaces; each host keeps its current row density. Keyboard focus and status
text remain visible.
After a successful paste or undo, the host supplies its confirmed rows through
`render`; the package does not invent or persist business data.



## Responsive columns and saved layouts

On wide screens, set `flexible: true` on the text column that should take
spare room. Set `flexMinWidth` in CSS pixels to raise its minimum. It defaults
to that column's `minWidth` (80 px if the host leaves `minWidth` out).
Other columns can set `growPriority` to a positive number. Lower numbers
grow first after the flexible column's first share. The flexible column
takes any remaining width. When the grid runs out of room, unmodified
secondary columns can shrink to their own minimums before the flexible
column shrinks to its floor. A dragged width remains fixed within the
current layout. A legacy Brief adapter that supplies no flexible column
gets a 200 px floor on Matter and growth for Person and Owes.

`savedLayout.load()` still reads the original layout shape. The grid keeps
changes in memory. Presentation hosts can implement the optional
`savedLayout.update(layoutOrNull)` callback to mirror those changes to host
memory. The existing visit adapter that supplies both `changed()` and
`saveView()` can continue using its memory-only `savedLayout.save()`
callback. A plain `load()/save()` store is read only from the grid. Use the
instance's `getLayout()` when the person saves a view. It returns a copy of
the current layout, or null while the grid is unmounted. Reset changes the
draft. The durable layout is written by the host's explicit Save view
operation. Responsive widths stay out of the saved shape.
