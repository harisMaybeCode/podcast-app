// One-time provisioning. This command never prints the password or the hash.
import { randomInt } from 'node:crypto'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { hashHostPassword } from '../host-auth.js'

const words = `
acorn acre air alarm album alien alley almond amber anchor apple apron arch art ash atlas aunt autumn
badge bag bake ball bamboo bank barn basket bath bay beach bean bear bee bell bench berry bike bird
blue boat book boots bowl box brain branch brass bread brick bridge broom brush bubble bucket butter
cable cake call camel camp candle candy canoe cap card carrot cart cat cave chair chalk cherry chess
chip city clay clock cloud coat coast coin cold cook coral couch cream creek crown cube cup curtain
daisy dance dawn day desk dew dice dish dog door dream dress drop drum duck dune dust
eagle ear earth east echo egg elm ember engine eye
face fair fan farm feather field fig film fire fish flag flame flower fog forest fork fox frog fruit
game garden gate gem gift girl glass goat gold grape grass green guitar
hair hand hat hawk heart hill home honey horse house hug
ice ink island item ivory
jam jar jazz jeans juice jump kite knee knot
lake lamp leaf lemon lid light lily lime line lion list loaf lock log lunch
magic mango map maple marble mask match meal melon milk mint moon mouse mug music
name nest net night north note nut
oak ocean olive orange owl
paint palm pan paper park path peach pear pen pencil piano pie pine pink pizza plane plate plum pond pool
quilt rabbit rain red ring river road rock roof room rope rose round ruby
sail sand sea seed shade shell ship shoe shop sky snow soap sock song south spoon spring star stone sun
table tail tea tent tiger toast town train tree truck
valley vase vine
wall water wave west wheat wheel white wind wing wood
yard yellow zebra zoo
arrow artist baby band bar bark bat bead beam belt bend blade blanket bloom board bone bottle boy bun bus
cab camera carpet castle center chain cheese chest choice circle class clean cliff cloth coffee collar
comet copper corn cotton crab crane crown crust curl curve
date deer dish dove dragon drift drive
edge eight elbow end even event
face family fence firefly five floor flute fly food foot frame fresh frost fuel fun
glove glow goose grain gray ground guide
hammer happy harbor harp heart hello high hive hole hoop hope horn hotel
idea iron jacket jelly joy key kiwi ladder lamb lane large laugh light link little loop love luck
mail maker mark market metal mild mill mirror model money monkey motor mountain movie
nail near new nice nine noise
open oven page pair panda paper party pasta pearl pepper phone photo picnic piece plant play point pony port post
queen quick radio rail rainbow rest ride rock roll rug run
salt school seat seven shape sheep shirt short sign silver six skate sled smile snake soft speed sport step stick sugar
tall team teeth tennis tile time tiny tool tower trail turtle two
up view voice walk warm watch whale window winter wish wolf world
`.trim().split(/\s+/)

function generate() {
  const pool = [...new Set(words)]
  const pick = () => pool.splice(randomInt(pool.length), 1)[0]
  return [pick(), pick(), pick()].join('-') + String(randomInt(100)).padStart(2, '0')
}

class Problem extends Error {}
async function syncFolder(path) {
  const dir = await open(dirname(path), 'r')
  try { await dir.sync() } finally { await dir.close() }
}

async function provision(env, out) {
  const parent = await lstat(dirname(env))
  const original = await lstat(env)
  // prepare.py creates a 0444 Docker bind mount inside a private 0700 folder.
  if (!parent.isDirectory() || !original.isFile() || original.nlink !== 1 ||
      ((parent.mode & 0o077) && (original.mode & 0o077))) {
    throw new Problem('Use a regular, private studio environment file.')
  }
  // The exclusive staging file also serializes attempts with different --out paths.
  const pending = env + '.password-pending'
  const file = await open(pending, 'wx', 0o600)
  let credential, published = false
  try {
    const text = await readFile(env, 'utf8')
    const config = parseEnv(text)
    if (Object.hasOwn(config, 'STUDIO_PASSWORD_HASH')) throw new Problem('A host password is already configured.')
    if (!(config.STUDIO_KEY?.length >= 32)) throw new Problem('Expected an existing studio environment with a host key.')
    const password = generate()
    const hash = await hashHostPassword(password)
    const updated = text + (text.endsWith('\n') ? '' : '\n') + 'STUDIO_PASSWORD_HASH=' + hash + '\n'
    if (parseEnv(updated).STUDIO_PASSWORD_HASH !== hash) throw new Problem('Check the existing environment file format.')
    await file.writeFile(updated)
    await file.chmod(original.mode & 0o777)
    await file.sync()
    credential = await open(out, 'wx', 0o600)
    await credential.writeFile(password + '\n')
    await credential.sync()
    await syncFolder(out)
    const current = await lstat(env)
    if (current.ino !== original.ino || current.dev !== original.dev || await readFile(env, 'utf8') !== text) {
      throw new Problem('The environment file changed during setup. Try again.')
    }
    await rename(pending, env)
    published = true
    await syncFolder(env)
  } finally {
    await credential?.close()
    await file.close()
    if (!published) {
      if (credential) await unlink(out)
      await unlink(pending)
    }
  }
}

process.umask(0o077)
try {
  const {values: {env, out}} = parseArgs({options: {env: {type: 'string'}, out: {type: 'string'}}})
  if (!env || !out) throw new Problem('Run node deploy/password.js --env PATH --out PATH.')
  await provision(resolve(env), resolve(out))
  console.log('Host password saved privately. Recreate the studio app container to load it.')
} catch (error) {
  console.error(error instanceof Problem ? error.message : error.code === 'EEXIST'
    ? 'A password file or pending setup already exists. Nothing was overwritten.'
    : 'Could not set up the host password. Check the command and file permissions.')
  process.exitCode = 1
}
