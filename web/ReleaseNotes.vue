<script lang="ts">
import { defineComponent, h, type VNodeChild } from 'vue'
import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked'
import { decodeHTMLStrict } from 'entities/decode'
import { GitPullRequest } from '@lucide/vue'

const repository = 'schlessera/agentic-design'
const github = 'https://github.com/'

function link(href:string, children:VNodeChild, title?:string) {
  return h('a',{href,title,target:'_blank',rel:'noopener noreferrer'},[children])
}

function markdownLink(token:Tokens.Link):VNodeChild {
  const label = render(token.tokens,false)
  const href = token.autolink ? token.href : decodeHTMLStrict(token.href)
  if (!/^https?:\/\//i.test(href) || !URL.canParse(href)) return label
  const url = new URL(href)
  if (url.username || url.password) return label

  // Keep the full destination, including comment anchors, and preserve
  // author-supplied link text. Only abbreviate literal GitHub URLs.
  if (url.origin === 'https://github.com' && token.autolink) {
    const ref = /^\/([\w-]+\/[\w.-]+)\/(?:(pull|issues)\/(\d+)|commit\/([a-f\d]{7,40}))\/?$/.exec(url.pathname)
    if (ref) {
      const [,repo,kind,number,commit] = ref
      const prefix = repo.toLowerCase() === repository ? '' : repo
      const text = commit ? (prefix ? prefix+'@' : '')+commit.slice(0,7) : prefix+'#'+number
      const icon = kind === 'pull' ? h(GitPullRequest,{size:12,'aria-hidden':true}) : null
      return link(url.href,[icon,text],url.href)
    }
  }
  return link(url.href,label,token.title ?? undefined)
}

function references(text:string):VNodeChild[] {
  const result:VNodeChild[] = []
  const pattern = /(?<![\w/])(?:@([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)(?![\w/-])|([\w-]+\/[\w.-]+)?#([1-9]\d*)\b)/gi
  let offset = 0
  for (const match of text.matchAll(pattern)) {
    const [label,user,repo,number] = match
    const path = user || (repo || repository)+'/issues/'+number
    result.push(text.slice(offset,match.index),link(github+path,label))
    offset = match.index+label.length
  }
  result.push(text.slice(offset))
  return result
}

// The release body comes from outside Studio. Build only known Vue elements.
// Raw HTML stays text and images never trigger requests from the workspace.
function render(tokens:Token[], allowLinks = true):VNodeChild[] {
  const children = (tokens:Token[]) => render(tokens,allowLinks)
  // The lexer has no extensions, so only built-in tokens occur here.
  return (tokens as MarkedToken[]).map((token):VNodeChild => {
    switch (token.type) {
      case 'space': case 'def': return null
      case 'heading': return h('h'+Math.min(6,token.depth+2),children(token.tokens))
      case 'paragraph': return h('p',children(token.tokens))
      case 'blockquote': case 'strong': case 'em': case 'del': return h(token.type,children(token.tokens))
      case 'hr': case 'br': return h(token.type)
      case 'list': return h(token.ordered ? 'ol' : 'ul',{start:token.start || undefined},children(token.items))
      case 'list_item': return h('li',children(token.tokens))
      case 'checkbox': return token.checked ? '☑ ' : '☐ '
      case 'code': return h('pre',[h('code',token.text)])
      case 'codespan': return h('code',token.text)
      case 'table': {
        const row = (cells:Tokens.TableCell[]) => h('tr',cells.map(cell=>h(cell.header ? 'th' : 'td',children(cell.tokens))))
        return h('table',[h('thead',[row(token.header)]),h('tbody',token.rows.map(row))])
      }
      case 'link': return allowLinks ? markdownLink(token) : children(token.tokens)
      case 'image': return render(token.tokens,false)
      case 'escape': return token.text
      case 'text': {
        if (token.tokens) return children(token.tokens)
        const text = decodeHTMLStrict(token.text)
        return allowLinks ? references(text) : text
      }
      default: return token.raw
    }
  })
}

export default defineComponent({
  props:{notes:{type:String,required:true}},
  render() {
    let body:VNodeChild[]
    try { body = render(Lexer.lex(this.notes,{gfm:true,breaks:true})) }
    catch { body = [this.notes] }
    return h('div',{class:'notes',tabindex:0,role:'region','aria-label':'Release notes'},body)
  },
})
</script>

<style scoped>
.notes { max-height:min(264px,35dvh); overflow:auto; overflow-wrap:anywhere; scrollbar-width:thin;
  margin:8px 0 10px; padding:2px 6px 2px 2px; color:var(--muted); line-height:1.55 }
.notes :is(h3,h4,h5,h6) { font-size:13px; font-weight:620; color:#1d2332; margin:12px 0 5px }
.notes :is(ul,ol) { margin:0; padding-left:1.3em }
.notes li + li { margin-top:7px }
.notes li::marker { color:#8a93a3 }
.notes :is(p,pre,blockquote,table,ul,ol) + :is(p,pre,blockquote,table,ul,ol) { margin-top:8px }
.notes > :first-child { margin-top:0 }
.notes a { color:var(--blue); font-weight:520; text-decoration:underline; text-underline-offset:2px;
  text-decoration-color:#2f56d959 }
.notes a:hover,.notes a:focus-visible { text-decoration-color:currentColor }
.notes a:has(svg) { display:inline-block; max-width:100% }
.notes a svg { vertical-align:-1px; margin-right:2px }
.notes strong { color:#1d2332; font-weight:620 }
.notes code { font-size:.94em; padding:1px 3px; border-radius:4px; background:var(--soft) }
.notes pre { white-space:pre-wrap; padding:7px; background:var(--soft); border-radius:6px; margin:0 }
.notes pre code { padding:0 }
.notes blockquote { margin:0; border-left:3px solid var(--line); padding-left:9px }
.notes table { width:100%; border-collapse:collapse; text-align:left }
.notes th,.notes td { border:1px solid var(--line); padding:3px 5px }
</style>
