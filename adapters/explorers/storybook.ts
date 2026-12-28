// The Storybook that we set up for a project without one: outside the project
// for a temporary preview, in a draft that adopts it, or in a new starter.
import type { Framework } from './discover.ts'

export const versions = { storybook: '11.0.5', typescript: '5.9.3', vite: '8.4.3', vue: '6.1.1' }

const vue = (framework: Framework) => framework === 'vue'
const renderer = (framework: Framework) => vue(framework) ? '@storybook/vue3-vite' : '@storybook/react-vite'

export function storybookPackages(framework: Framework): Record<string, string> {
  return { storybook: versions.storybook, [renderer(framework)]: versions.storybook, typescript: versions.typescript }
}

/** A configuration outside the project also needs the project's Vite settings. */
export function storybookMain(framework: Framework, stories: string, project?: { base: string; packages: string[] }) {
  if (!project) return `export default { stories: ['${stories}'], framework: '${renderer(framework)}' }\n`
  return `
    import { loadConfigFromFile, mergeConfig } from 'vite'
    ${vue(framework) ? "import vue from '@vitejs/plugin-vue'" : ''}
    export default {
      framework: '${renderer(framework)}',
      stories: ['${stories}'],
      async viteFinal(config) {
        const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, undefined, ${JSON.stringify(project.base)})
        const { resolve, css, define, plugins } = loaded?.config ?? {}
        const configPlugins = [...(plugins || [])]
        ${vue(framework) ? "if (!configPlugins.flat(Infinity).some(p => p?.name === 'vite:vue')) configPlugins.push(vue())" : ''}
        return mergeConfig(config, {
          resolve: { ...resolve, dedupe: ${JSON.stringify(project.packages)} },
          css,
          define,
          plugins: configPlugins,
        })
      },
    }
  `
}

/** `imported` differs from the component's name for a named export. */
export function componentStories(component: string, source: string, title: string, stories: Record<string, object>, imported = component) {
  return `import ${imported} from ${JSON.stringify(source)}
export default { title: '${title}', component: ${component} }
${Object.entries(stories).map(([story, args]) => `export const ${story} = { args: ${JSON.stringify(args)} }`).join('\n')}
`
}

/** Its ID stays the same when a project adopts its temporary Storybook. */
export const firstStory = (imported: string, source: string, args: object = {}) =>
  componentStories('Subject', source, 'Preview/Component', { Default: args }, imported)
