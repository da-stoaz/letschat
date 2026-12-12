import { QueryClient } from '@tanstack/react-query'

/** Shared so non-React code (uploads) can refresh cached queries. */
export const queryClient = new QueryClient()
