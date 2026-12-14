import axios from 'axios'
import { Kind, parse, print, valueFromASTUntyped } from 'graphql'
import { ISRAFEL_ORIGIN } from '../configs/config.js'

/*
 * S2-25 gate for /api/v2/member-subscription/v2.
 *
 * This path proxies GraphQL straight to an ACL-off Israfel and used to forward any
 * document for a valid token (allMembers / allMagazineOrders / allUsers ...). The
 * gate allowlists only the root fields the website uses here, binds member reads to
 * the caller's own firebaseId, and checks record ownership itself for mutations — it
 * does NOT rely on Israfel's access control.
 *
 * Runs AFTER requestAuthentication (which verifies the token via tokenState).
 */

// Fields the website may set; anything else is rejected so a member cannot flip
// billing fields (e.g. isActive / periodEndDatetime) — ownership is checked, the
// changed fields are not.
const MEMBER_EDITABLE_FIELDS = [
  'tos',
  'name',
  'phone',
  'gender',
  'birthday',
  'address',
  'city',
  'country',
  'district',
]
const SUBSCRIPTION_EDITABLE_FIELDS = [
  'note',
  'isCanceled',
  'nextFrequency',
  'changePlanDatetime',
]

const hasOnlyKeys = (value, allowed) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => allowed.includes(key))

const isNonEmptyString = (value) => typeof value === 'string' && value !== ''

const ALLOWED_ROOT_FIELDS = {
  // queries — where must contain only firebaseId and match the caller
  member: {
    operation: 'query',
    argNames: ['where'],
    allowArgs: (args, uid) =>
      hasOnlyKeys(args.where, ['firebaseId']) && args.where.firebaseId === uid,
  },
  allMembers: {
    operation: 'query',
    argNames: ['where'],
    allowArgs: (args, uid) =>
      hasOnlyKeys(args.where, ['firebaseId']) && args.where.firebaseId === uid,
  },
  // mutations — target a record by id; the gate (not Israfel) enforces ownership
  // via fetchOwnedIds, and only allowlisted fields may be set
  updatemember: {
    operation: 'mutation',
    argNames: ['id', 'data'],
    allowArgs: (args) =>
      isNonEmptyString(args.id) && hasOnlyKeys(args.data, MEMBER_EDITABLE_FIELDS),
  },
  updatesubscription: {
    operation: 'mutation',
    argNames: ['id', 'data'],
    allowArgs: (args) =>
      isNonEmptyString(args.id) &&
      hasOnlyKeys(args.data, SUBSCRIPTION_EDITABLE_FIELDS),
  },
}

// Token already verified upstream (requestAuthentication/tokenState); here we only
// decode the JWT payload to read the uid claim (no re-verification).
function getUidFromAuthHeader(authHeader) {
  const match = /^Bearer\s+(.+)$/i.exec(authHeader || '')
  if (!match) return undefined
  const segments = match[1].split('.')
  if (segments.length !== 3) return undefined
  try {
    const payload = JSON.parse(
      Buffer.from(segments[1], 'base64').toString('utf-8')
    )
    const uid = payload.user_id || payload.sub
    return typeof uid === 'string' && uid !== '' ? uid : undefined
  } catch (err) {
    return undefined
  }
}

// Fields the website selects on member/subscription/payment. The selection set is
// validated against this allowlist so a nested relationship that fans out to other
// members (e.g. member -> group -> member, which an ACL-off Israfel would not
// filter) cannot be reached by selecting it under an own-scoped root query.
const ALLOWED_SELECTION_FIELDS = new Set([
  // member
  'id',
  'firebaseId',
  'email',
  'type',
  'tos',
  'name',
  'gender',
  'birthday',
  'phone',
  'country',
  'city',
  'district',
  'address',
  // subscription (relationship + fields)
  'subscription',
  'orderNumber',
  'frequency',
  'periodFirstDatetime',
  'postId',
  'paymentMethod',
  'oneTimeEndDatetime',
  'isActive',
  'periodEndDatetime',
  'periodNextPayDatetime',
  'isCanceled',
  'nextFrequency',
  'changePlanDatetime',
  'note',
  'linePayStatus',
  // payments (relationships + fields)
  'newebpayPayment',
  'paymentTime',
  'amount',
  'cardInfoLastFour',
  'createdAt',
  'status',
  'linepayPayment',
  'payInfoMethod',
  'transactionTime',
  'maskedCreditCardNumber',
  'returnCode',
  'googlePlayPayment',
  'transactionDatetime',
])

// Recursively require every selected field to be in the allowlist, and reject
// fragment spreads / inline fragments (which could otherwise hide a disallowed
// field such as group). Nested arguments are not inspected — relationship fields
// only fan out within the caller's own subtree.
function isSelectionAllowed(selectionSet) {
  if (!selectionSet) return true
  for (const selection of selectionSet.selections) {
    if (selection.kind !== Kind.FIELD) return false
    const name = selection.name.value
    if (name !== '__typename' && !ALLOWED_SELECTION_FIELDS.has(name)) return false
    if (!isSelectionAllowed(selection.selectionSet)) return false
  }
  return true
}

export function evaluateMemberSubscriptionRequest(body, uid) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { reason: 'body-not-single-object' }
  }
  const { query, variables } = body
  if (typeof query !== 'string') {
    return { reason: 'query-missing' }
  }
  if (
    variables !== undefined &&
    variables !== null &&
    (typeof variables !== 'object' || Array.isArray(variables))
  ) {
    return { reason: 'variables-not-object' }
  }

  let document
  try {
    document = parse(query, { noLocation: true, maxTokens: 2000 })
  } catch (err) {
    return { reason: 'query-unparseable' }
  }

  if (document.definitions.length !== 1) {
    return { reason: 'not-single-operation' }
  }
  const operation = document.definitions[0]
  if (
    operation.kind !== Kind.OPERATION_DEFINITION ||
    operation.directives?.length
  ) {
    return { reason: 'not-single-operation' }
  }

  const { selections } = operation.selectionSet
  if (selections.length !== 1) {
    return { reason: 'not-single-root-field' }
  }
  const root = selections[0]
  if (root.kind !== Kind.FIELD || root.alias || root.directives?.length) {
    return { reason: 'not-single-root-field' }
  }

  const rootField = root.name.value
  const rule = ALLOWED_ROOT_FIELDS[rootField]
  if (!rule) {
    return { reason: 'root-field-not-allowed', rootField }
  }
  if (rule.operation !== operation.operation) {
    return { reason: 'wrong-operation-type', rootField }
  }

  // Resolve variables to real values so a default value in the document
  // cannot satisfy the checks.
  const args = Object.create(null)
  for (const arg of root.arguments ?? []) {
    args[arg.name.value] = valueFromASTUntyped(arg.value, variables ?? {})
  }
  if (!hasOnlyKeys(args, rule.argNames) || !rule.allowArgs(args, uid)) {
    return { reason: 'arguments-not-allowed', rootField }
  }

  // Restrict the selection set to allowlisted fields so a nested relationship that
  // fans out to other members (e.g. group) cannot be read under an own-scoped root.
  if (!isSelectionAllowed(root.selectionSet)) {
    return { reason: 'selection-not-allowed', rootField }
  }

  // Mutations address a record by id; ownership is confirmed before forwarding.
  const mutationOwnership =
    operation.operation === 'mutation'
      ? { rootField, id: args.id }
      : null

  // Forward the re-printed document so Israfel executes exactly what was checked.
  return {
    forwardBody: {
      query: print(document),
      variables: variables ?? undefined,
    },
    mutationOwnership,
  }
}

// Resolve the caller's own member id + subscription ids (scoped by their firebaseId)
// so a mutation can only target records that belong to them.
const OWNED_IDS_QUERY = `query memberOwnedIds($firebaseId: String!) {
  member(where: { firebaseId: $firebaseId }) {
    id
    subscription {
      id
    }
  }
}`

async function fetchOwnedIds(uid, req) {
  const headers = Object.assign({}, req.headers)
  delete headers.host
  delete headers['content-length']
  headers['content-type'] = 'application/json'

  const response = await axios({
    method: 'POST',
    url: `${ISRAFEL_ORIGIN}/api/graphql/member`,
    headers,
    data: { query: OWNED_IDS_QUERY, variables: { firebaseId: uid } },
    timeout: 10000,
  })

  const member = response?.data?.data?.member
  if (!member || typeof member.id !== 'string') return null
  const subscriptionIds = new Set(
    (member.subscription ?? [])
      .map((s) => s?.id)
      .filter((id) => typeof id === 'string')
  )
  return { memberId: member.id, subscriptionIds }
}

export function isMutationTargetOwned(mutationOwnership, owned) {
  if (!owned) return false
  if (mutationOwnership.rootField === 'updatemember') {
    return mutationOwnership.id === owned.memberId
  }
  // updatesubscription
  return owned.subscriptionIds.has(mutationOwnership.id)
}

export default function memberGqlGate() {
  return async (req, res, next) => {
    const reject = (status, reason, rootField) => {
      // eslint-disable-next-line no-console
      console.log(
        JSON.stringify({
          severity: 'NOTICE',
          message: 'member-subscription v2 gate rejected a request',
          gate: { reason, rootField, status },
        })
      )
      res
        .status(status)
        .json({ status: 'fail', data: { title: 'Request not allowed.' } })
    }

    // Fail closed: only POST GraphQL is served here. A non-POST request (e.g.
    // GET ?query=...) must not skip the gate and reach Israfel's Apollo, which
    // executes queries over GET — S2-25 bypass.
    if (req.method !== 'POST') {
      reject(405, 'method-not-allowed')
      return
    }

    const uid = getUidFromAuthHeader(req.headers?.authorization)
    if (!uid) {
      reject(401, 'token-without-uid')
      return
    }

    const result = evaluateMemberSubscriptionRequest(req.body, uid)
    if (result.reason) {
      reject(403, result.reason, result.rootField)
      return
    }

    // Mutation target is addressed by id — confirm it belongs to the caller.
    if (result.mutationOwnership) {
      let owned
      try {
        owned = await fetchOwnedIds(uid, req)
      } catch (err) {
        reject(403, 'ownership-lookup-failed', result.mutationOwnership.rootField)
        return
      }
      if (!isMutationTargetOwned(result.mutationOwnership, owned)) {
        reject(403, 'mutation-target-not-owned', result.mutationOwnership.rootField)
        return
      }
    }

    // Replace the body with the validated / re-printed document.
    req.body = result.forwardBody
    next()
  }
}
