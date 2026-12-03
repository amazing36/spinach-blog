#!/usr/bin/env node
/**
 * 把写作区（写作/）的草稿发布到文章区（src/content/posts/）
 *
 * 用法：
 *   node scripts/publish-draft.mjs "文章标题"          # 发布一篇
 *   node scripts/publish-draft.mjs --all               # 发布全部
 *   node scripts/publish-draft.mjs "文章标题" --dry     # 只看会做什么，不落盘
 *
 * 做的事：
 *   1. 读 写作/<标题>.md（或 写作/<标题>/index.md）
 *   2. 没有 frontmatter 就补一份（title/published/description/tags/category/image/draft）
 *   3. 图片：把 写作/ 里引用的本地图片复制到 src/content/posts/images/<标题>/，
 *      并把 markdown 里的引用改写成 images/<标题>/xxx.png
 *      （能自动认 Obsidian 的 ![[xxx.png]] 写法）
 *   4. 写入 src/content/posts/<标题>.md
 *   5. 草稿文件保留在原处（不删），方便继续改；重复执行会覆盖已发布版本
 */

import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")

const DRAFT_DIR = path.join(ROOT, "写作")
const POSTS_DIR = path.join(ROOT, "src/content/posts")
const IMG_ROOT = path.join(POSTS_DIR, "images")

// 找图片时额外搜索的目录（Obsidian 附件常见落点）
const IMG_SEARCH_DIRS = [DRAFT_DIR, path.join(DRAFT_DIR, "attachments"), path.join(DRAFT_DIR, "images")]
const IMG_EXT = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i

// 图片文件名里的空格会让 markdown 链接失效（需要 %20），统一换成短横线
function safeName(file) {
  return path.basename(file).replace(/\s+/g, "-")
}

const args = process.argv.slice(2)
const dry = args.includes("--dry")
const all = args.includes("--all")
const title = args.filter((a) => !a.startsWith("--"))[0]

function today() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function die(msg) {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

function findDrafts() {
  if (!fs.existsSync(DRAFT_DIR)) return []
  const out = []
  for (const entry of fs.readdirSync(DRAFT_DIR, { withFileTypes: true })) {
    if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
      if (/^readme\.mdx?$/i.test(entry.name)) continue // 说明文件不算文章
      out.push({ name: path.parse(entry.name).name, file: path.join(DRAFT_DIR, entry.name) })
    } else if (entry.isDirectory() && entry.name !== "attachments" && entry.name !== "images") {
      const idx = ["index.md", "index.mdx"].map((f) => path.join(DRAFT_DIR, entry.name, f)).find((f) => fs.existsSync(f))
      if (idx) out.push({ name: entry.name, file: idx })
    }
  }
  return out
}

function resolveImage(ref, draftFile) {
  if (/^(https?:)?\/\//i.test(ref) || ref.startsWith("data:")) return null
  const clean = decodeURI(ref.split("#")[0].split("?")[0])
  const candidates = [
    path.resolve(path.dirname(draftFile), clean),
    path.resolve(DRAFT_DIR, clean),
    ...IMG_SEARCH_DIRS.map((d) => path.resolve(d, path.basename(clean))),
  ]
  // Obsidian 附件可能在任何子目录里，兜底全库搜文件名
  const hit = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile())
  if (hit) return hit
  const base = path.basename(clean)
  const stack = [DRAFT_DIR]
  while (stack.length) {
    const dir = stack.pop()
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!e.name.startsWith(".")) stack.push(path.join(dir, e.name))
      } else if (e.name === base) {
        return path.join(dir, e.name)
      }
    }
  }
  return null
}

function processOne(draft) {
  const raw = fs.readFileSync(draft.file, "utf8")
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  let frontmatter = fmMatch ? fmMatch[1] : null
  let body = fmMatch ? raw.slice(fmMatch[0].length) : raw

  const imgDir = path.join(IMG_ROOT, draft.name)
  const usedImages = []

  // 1. Obsidian 图片嵌入 ![[]] / [[]]
  body = body.replace(/!\[\[([^\]]+)\]\]/g, (m, inner) => {
    const ref = inner.split("|")[0].trim() // 去掉 |宽度 之类
    const src = resolveImage(ref, draft.file)
    if (!src || !IMG_EXT.test(src)) return m
    usedImages.push({ src, name: safeName(src) })
    return `![](images/${draft.name}/${safeName(src)})`
  })

  // 2. 标准 markdown 图片
  body = body.replace(/(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (m, pre, ref, post) => {
    const src = resolveImage(ref, draft.file)
    if (!src || !IMG_EXT.test(src)) return m
    usedImages.push({ src, name: safeName(src) })
    return `${pre}images/${draft.name}/${safeName(src)}${post}`
  })

  // 3. 占位图（图还没画/还没截）
  body = body.replace(/(!\[[^\]]*\]\()((?!https?:|images\/|\/)\S+)(\))/g, (m, pre, ref, post) => {
    const src = resolveImage(ref, draft.file)
    if (src) return m
    console.log(`  ⚠ 图片找不到，已保留原样待你补：${ref}`)
    return m
  })

  // frontmatter 补全
  const needs = { title: draft.name, published: today(), description: "", image: "", tags: "[]", category: "", draft: "true" }
  if (!frontmatter) {
    frontmatter = Object.entries(needs)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")
    console.log(`  + 补 frontmatter（draft: true，发布时改 false）`)
  } else {
    const missing = Object.entries(needs).filter(([k]) => !new RegExp(`^${k}:`, "m").test(frontmatter))
    // 把缺的键插到 --- 分隔线之前，别插到 description 那行后面
    if (missing.length) frontmatter += "\n" + missing.map(([k, v]) => `${k}: ${v}`).join("\n")
  }

  const out = `---\n${frontmatter}\n---\n${body.startsWith("\n") ? body : "\n" + body}`
  const target = path.join(POSTS_DIR, `${draft.name}.md`)

  if (dry) {
    console.log(`[dry] ${path.relative(ROOT, draft.file)} → ${path.relative(ROOT, target)}（图片 ${usedImages.length} 张）`)
    return
  }

  // 复制图片
  if (usedImages.length) {
    fs.mkdirSync(imgDir, { recursive: true })
    for (const img of usedImages) {
      const dest = path.join(imgDir, img.name)
      if (path.resolve(img.src) !== path.resolve(dest)) fs.copyFileSync(img.src, dest)
      console.log(`  🖼  ${img.name}`)
    }
  }

  fs.writeFileSync(target, out, "utf8")
  console.log(`✓ ${path.relative(ROOT, draft.file)} → ${path.relative(ROOT, target)}`)
}

// ---- main ----
if (!all && !title) {
  console.log(`用法:
  node scripts/publish-draft.mjs "文章标题"      发布一篇
  node scripts/publish-draft.mjs --all           发布全部
加 --dry 只看会做什么。

写作区里的文件：`)
  const drafts = findDrafts()
  if (!drafts.length) console.log("  （空，先在 写作/ 里写点东西吧）")
  drafts.forEach((d) => console.log(`  - ${d.name}`))
  process.exit(all ? 0 : 1)
}

const drafts = findDrafts()
if (!drafts.length) die(`写作区里没有草稿：${DRAFT_DIR}`)

const picked = all ? drafts : drafts.filter((d) => d.name === title)
if (!picked.length) {
  die(`没找到「${title}」。写作区里现有：${drafts.map((d) => d.name).join("、")}`)
}

for (const d of picked) processOne(d)