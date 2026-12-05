# The grid component, a pinned copy

The files in this folder draw the Brief as a grid. The app uses Grid 2.6.0 with [Tabulator](https://github.com/olifolkerd/tabulator) 6.7.1.

- **Copied unchanged.** Each file is byte for byte the file at the source commit below. Nothing in this folder is edited here: what this program adds is in its own files, beside this folder.
- **Licences.** The owner approved copying the component's own two files into this repository under its licence, the [Apache License 2.0](../../../../LICENSE). Tabulator's two files are under the MIT licence, whose notice is [LICENSE-tabulator](LICENSE-tabulator).
- **A newer version** is brought in on purpose, in a change of its own: the files are replaced together, and this record with them.
- **Checked.** `modules/app/test/grid-copy.test.ts` fails when a file here differs from its size or SHA-256 below, or when this folder holds a file this record does not list.

Source commit `687de9dd952a27512dceb92d82f4a5ce9d3c0f48` on `main`, where `packages/grid/` is tree `f7c749526beb1fe2638793bd1fd51254e122c4a0`. The scripts and stylesheets are from `packages/grid/dist/` at that commit, and the Tabulator notice is from `packages/grid/LICENSE-tabulator`.

| File | What it is | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `dilli-grid.browser.js` | The component's browser script, version 2.6.0 | 168619 | `ba9e751b2ddc4bfaba6cf6f330c56e5eddba15c6fd50af5b15411da2d3c1e6b8` |
| `dilli-grid.css` | The component's stylesheet, version 2.6.0 | 20623 | `425271013c6e7a7b5c55c0ea8c5aa0cd134fd92a057e4b89d27a34d5f6051fce` |
| `tabulator.min.js` | Tabulator's browser script, version 6.7.1 | 456608 | `ab294457cabbded4acf633a66912ca6358a71e6590e0c245369ca05d7e4ccfd1` |
| `tabulator.min.css` | Tabulator's stylesheet, version 6.7.1 | 29499 | `0603483fa5864dd2666208a30d5b3de7459ae97fc8ef3b9d9e163cde7656ec50` |
| `LICENSE-tabulator` | Tabulator's MIT licence notice | 1083 | `6e4f84aeb051611a3b3bc1f3bb55b8c3bb35cd19a63655fbcd504c6390b4388e` |
