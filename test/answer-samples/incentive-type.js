import express from 'express'
import { Siren } from '@novatorius/siren'

// Reads SIREN_API_KEY and SIREN_SIGNING_SECRET from the environment.
const siren = new Siren()
const answers = siren.apps.requestHandler()

answers.on('incentiveType', 'pay-on-closed-deals', ({ data }) => {
  // A tenth of the transaction, shared by every engagement. A lead earns nothing here.
  const transaction = data.transaction
  if (!transaction || transaction.units !== data.program.units) return { outcome: 'none' }
  return { outcome: 'award', units: transaction.units, pool: Math.floor(transaction.total / 10), engagementIds: data.engagements.map((e) => e.engagementId) }
})

express().post('/siren', express.raw({ type: 'application/json' }), answers).listen(3000)
