import { Navigate, useParams } from 'react-router-dom'
import { GroupView } from '../features/groups/GroupView'

export function GroupPage() {
  const groupId = Number(useParams().groupId)
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return <Navigate to="/app/dm/friends" replace />
  // Keyed so switching groups resets per-conversation view state.
  return <GroupView key={groupId} groupId={groupId} />
}
