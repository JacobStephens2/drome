import type { ShareCardData } from '../core/types'
import { Sheet } from '../ui/Sheet'

export function ShareCardSheet({ onClose }: { onClose: () => void; data: ShareCardData }) {
  return <Sheet title="Share" onClose={onClose}>soon</Sheet>
}
