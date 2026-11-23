import type { IconProps } from './icons/props.ts'
import { FISH_LOGO_PATH, FISH_LOGO_VIEWBOX } from './FishLogo.tsx'

/** Display options for the official brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading Heartforge mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the full Heartforge wordmark.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading Heartforge mark.
 * @returns the wordmark svg (aria-hidden decorative brand art).
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  const width = includeMark ? 182 : 156
  const markScale = 20 / FISH_LOGO_VIEWBOX.height
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={includeMark ? '0 0 182 24' : '26 0 156 24'}
      fill="none"
      aria-hidden="true"
    >
      {includeMark && (
        <g transform={`translate(${(24 - FISH_LOGO_VIEWBOX.width * markScale) / 2} 2) scale(${markScale})`}>
          <path d={FISH_LOGO_PATH} fill="currentColor" fillRule="evenodd" />
        </g>
      )}
      <text
        x="28"
        y="17.5"
        fill="currentColor"
        fontFamily="Montserrat, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif"
        fontSize="15"
        fontWeight="700"
        letterSpacing="0.3"
      >
        Heartforge
      </text>
      <rect x="129.348" y="5.5" width="52" height="14" rx="2" fill="currentColor" />
      <text
        x="155.348"
        y="15.6"
        textAnchor="middle"
        fill="var(--dsw-alias-label-primary-inverted)"
        fontFamily="Inter, 'Segoe UI', Arial, sans-serif"
        fontSize="8.5"
        fontWeight="600"
        letterSpacing="1.2"
      >
        AGENT
      </text>
    </svg>
  )
}
