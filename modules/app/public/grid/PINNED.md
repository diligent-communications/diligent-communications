# The grid component, a pinned copy

The files in this folder draw the Brief as a grid. They are the owner's grid component, version 2.5.18, a layer the owner wrote over [Tabulator](https://github.com/olifolkerd/tabulator) 6.7.1, with Tabulator's own files as that version ships them.

- **Copied unchanged.** Each file is byte for byte the file at the source commit below. Nothing in this folder is edited here: what this program adds is in its own files, beside this folder.
- **Licences.** The owner approved copying the component's own two files into this repository under its licence, the [Apache License 2.0](../../../../LICENSE). Tabulator's two files are under the MIT licence, whose notice is [LICENSE-tabulator](LICENSE-tabulator).
- **A newer version** is brought in on purpose, in a change of its own: the files are replaced together, and this record with them.
- **Checked.** `modules/app/test/grid-copy.test.ts` fails when a file here differs from its size or SHA-256 below, or when this folder holds a file this record does not list.

Source commit: `8c760729b352d415abf644fd171ef5726ce9ff46`

| File | What it is | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `dilli-grid.browser.js` | The component's browser script, version 2.5.18 | 156050 | `33116715190f4f2cc49b64d08d275c8543a4d34c4d8a7ec22a94e4696a7ef0d6` |
| `dilli-grid.css` | The component's stylesheet, version 2.5.18 | 17405 | `013e26218fc367f0312a6dd0a10c94f9c63a77ffadda7b99124953ac67dbab17` |
| `tabulator.min.js` | Tabulator's browser script, version 6.7.1 | 456608 | `ab294457cabbded4acf633a66912ca6358a71e6590e0c245369ca05d7e4ccfd1` |
| `tabulator.min.css` | Tabulator's stylesheet, version 6.7.1 | 29499 | `0603483fa5864dd2666208a30d5b3de7459ae97fc8ef3b9d9e163cde7656ec50` |
| `LICENSE-tabulator` | Tabulator's MIT licence notice | 1083 | `6e4f84aeb051611a3b3bc1f3bb55b8c3bb35cd19a63655fbcd504c6390b4388e` |
