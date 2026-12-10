# 聊天渲染的第三方浏览器模块

- `markdown-it-15.0.3.mjs` 来自 npm 包 `markdown-it@15.0.3` 的 `dist/browser/markdown-it.esm.min.mjs`。去掉了未随工作室提供的源码映射引用。许可证见 `markdown-it.LICENSE` 和 `markdown-it-dependencies.LICENSE`。
- `highlight-11.12.0.js` 和 `highlight-powershell-11.12.0.js` 来自 npm 包 `@highlightjs/cdn-assets@11.12.0` 的 `es/highlight.min.js` 和 `es/languages/powershell.min.js`。许可证见 `highlight.LICENSE`。

工作室通过同源静态资源加载这些模块，可直接使用 `npm start` 启动。
