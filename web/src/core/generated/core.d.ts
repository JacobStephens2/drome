export class Core {
  constructor(image?: Uint8Array | null)
  call(method: string, args: string): string
  image(): Uint8Array
  free(): void
}
export default function init(options: { module_or_path: BufferSource | Response }): Promise<unknown>
