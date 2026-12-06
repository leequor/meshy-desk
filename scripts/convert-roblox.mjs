import { resolve } from 'node:path'
import { convertLocalGlb } from '../dist/src/meshy/viewer-export.js'
const [source, destination] = process.argv.slice(2)
if (!source || !destination) throw new Error('Usage: node scripts/convert-roblox.mjs <original.glb> <output-roblox.glb>')
console.log(JSON.stringify(await convertLocalGlb(resolve(source), resolve(destination)), null, 2))
