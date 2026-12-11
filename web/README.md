# Web

The Svelte 5 app behind the demo at [kishan-prajapati-242.github.io/aftergreen](https://kishan-prajapati-242.github.io/aftergreen/). Right now it's the older prototype. It shows ranked evidence for three made-up failures, and it can rank a new question in the browser using the Go retriever compiled to WebAssembly. It doesn't diagnose failures yet.

It needs Node 22.18 or later, plus Go to build the WebAssembly file.

```sh
npm install
npm run dev      # http://127.0.0.1:5173
npm test
npm run build    # static site in dist/
```

`npm run build:worker` makes the build that the Cloudflare Worker in `../worker` serves.
