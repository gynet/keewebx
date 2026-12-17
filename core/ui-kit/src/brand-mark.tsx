/** @jsxImportSource preact */
/** The KeeWebX mark, blue colorway. */
export function Mark({ size }: { size: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true" focusable="false">
            <path
                fill="#0a6fe8"
                d="M160 0H352C460 0 512 52 512 160V352C512 460 460 512 352 512H160C52 512 0 460 0 352V160C0 52 52 0 160 0Z"
            />
            <g transform="translate(256 256) scale(0.88) translate(-256 -256)">
                <g fill="#16181d" transform="rotate(-40 256 262)">
                    <rect x="234" y="78" width="44" height="140" rx="7" />
                    <rect x="234" y="306" width="44" height="140" rx="7" />
                </g>
                <g fill="none" stroke="#fff" stroke-linecap="round" transform="rotate(40 256 262)">
                    <circle cx="256" cy="122" r="42.5" stroke-width="39" />
                    <path d="M256 192V420" stroke-width="44" />
                    <path d="M256 372H314" stroke-width="42.5" />
                </g>
            </g>
        </svg>
    );
}
