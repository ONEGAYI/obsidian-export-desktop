import { checkVault, exportVault } from './index.ts'
import { launch, target, version } from './launch.ts'
import { makeUpdateHandler } from './update.ts'

launch({ checkVault, exportVault, update: makeUpdateHandler({ version, triple: target }) })
