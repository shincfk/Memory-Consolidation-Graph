# Release Checklist

Build before packaging:

```bash
npm install
npm run build
```

Package these runtime files:

```text
manifest.json
main.js
styles.css
README.md
assets/buy-me-a-coffee.jpg
assets/wechat.jpg
```

Do not package:

```text
node_modules/
src/
package-lock.json
package.json
tsconfig.json
esbuild.config.mjs
data.json
```

Install folder should match the manifest id:

```text
.obsidian/plugins/memory-consolidation-graph/
```

Pre-release checks:

```bash
npm run build
```

Then verify in Obsidian:

- plugin loads without console errors
- settings page opens
- Support & Connect images render
- `Generate dream review packet` creates a packet
- Review Panel opens
- a review decision writes to `memory/dream/review/YYYY-MM-DD-review-decisions.md`
- automatic schedules remain disabled by default
