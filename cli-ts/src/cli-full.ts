import { checkVault, exportVault } from './index.ts'
import { launch, version } from './launch.ts'
import { makeUpdateHandler } from './update.ts'

launch({ checkVault, exportVault, update: makeUpdateHandler({ version }) })
