import React from "react";

interface IconProps {
  size?: number;
  className?: string;
}

const base = (size = 14, className?: string): React.SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  className,
  "aria-hidden": true,
});

export const MarshLogo: React.FC<{ size?: number }> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
    <path
      d="M32 5L55 18.2V45.8L32 59L9 45.8V18.2L32 5Z"
      fill="var(--marsh-surface-2)"
      stroke="var(--marsh-border-strong)"
      strokeWidth="3.2"
    />
    <path
      d="M25.5 32H30C34 32 35 23 39.5 23H45"
      stroke="var(--marsh-text-primary)"
      strokeWidth="4.2"
      strokeLinecap="round"
    />
    <path
      d="M29 32C34 32 35 41 39.5 41H45"
      stroke="var(--marsh-text-muted)"
      strokeWidth="3.4"
      strokeLinecap="round"
      strokeDasharray="2.5 5"
    />
    <path
      d="M20.5 23.5L22.5 29.5L28.5 32L22.5 34.5L20.5 40.5L18.5 34.5L12.5 32L18.5 29.5L20.5 23.5Z"
      fill="var(--marsh-accent)"
    />
    <circle cx="45.5" cy="23" r="4" fill="var(--marsh-accent)" />
    <circle cx="45.5" cy="41" r="3.4" stroke="var(--marsh-text-muted)" strokeWidth="2.8" fill="var(--marsh-surface-2)" />
  </svg>
);

export const RefreshIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
    <path d="M16 16h5v5" />
  </svg>
);

export const PanelLeftOpenIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect x="2" y="3" width="20" height="18" rx="3" />
    <path d="M9 3v18m5-12 3 3-3 3" />
  </svg>
);

export const SearchIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <circle cx="11" cy="11" r="8" />
    <path d="m21 21-4.3-4.3" />
  </svg>
);

export const ChevronLeftIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m15 18-6-6 6-6" />
  </svg>
);

export const ChevronRightIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m9 18 6-6-6-6" />
  </svg>
);

export const ChevronDownIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m6 9 6 6 6-6" />
  </svg>
);

export const CopyIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect width="14" height="14" x="8" y="8" rx="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

export const CheckIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

export const TerminalIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <polyline points="4 17 10 11 4 5" />
    <line x1="12" x2="20" y1="19" y2="19" />
  </svg>
);

export const FileIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
    <path d="M14 2v4a2 2 0 0 0 2 2h4" />
  </svg>
);

export const GitBranchIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <line x1="6" x2="6" y1="3" y2="15" />
    <circle cx="18" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <path d="M18 9a9 9 0 0 1-9 9" />
  </svg>
);

export const AlertIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </svg>
);

export const MessageIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
  </svg>
);

export const SparkIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
  </svg>
);

export const StopIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect width="14" height="14" x="5" y="5" rx="2" />
  </svg>
);

export const ExternalIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M15 3h6v6" />
    <path d="M10 14 21 3" />
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
  </svg>
);

export const ActivityIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
  </svg>
);

export const LayersIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
    <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
    <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
  </svg>
);

export const BarChartIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <line x1="12" x2="12" y1="20" y2="10" />
    <line x1="18" x2="18" y1="20" y2="4" />
    <line x1="6" x2="6" y1="20" y2="16" />
  </svg>
);

export const FolderIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </svg>
);

export const AtSignIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="4" />
    <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
  </svg>
);

export const PinIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </svg>
);

export const ShieldIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
  </svg>
);

export const CrownIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M3 18h18" />
    <path d="M4 15l1.8-9.5L10 9.5 12 4.5l2 5 4.2-4L20 15H4z" />
  </svg>
);

export const UsersIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
  </svg>
);

export const NetworkIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="5" r="3" />
    <circle cx="5" cy="19" r="3" />
    <circle cx="19" cy="19" r="3" />
    <line x1="10.5" y1="7.5" x2="6.5" y2="16.5" />
    <line x1="13.5" y1="7.5" x2="17.5" y2="16.5" />
    <line x1="8" y1="19" x2="16" y2="19" />
  </svg>
);

export const CodeIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <polyline points="16 18 22 12 16 6" />
    <polyline points="8 6 2 12 8 18" />
  </svg>
);

export const PlayIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <polygon points="6 3 20 12 6 21 6 3" fill="currentColor" stroke="none" />
  </svg>
);

export const PauseIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
    <rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
  </svg>
);

export const PlusIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M5 12h14" />
    <path d="M12 5v14" />
  </svg>
);

export const SendIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="m22 2-7 20-4-9-9-4Z" />
    <path d="M22 2 11 13" />
  </svg>
);

export const DownloadIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" x2="12" y1="15" y2="3" />
  </svg>
);

export const LayoutIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect width="7" height="9" x="3" y="3" rx="1" />
    <rect width="7" height="5" x="14" y="3" rx="1" />
    <rect width="7" height="9" x="14" y="12" rx="1" />
    <rect width="7" height="5" x="3" y="16" rx="1" />
  </svg>
);

export const SkipStartIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <line x1="6" y1="5" x2="6" y2="19" />
    <polygon points="18 5 8 12 18 19 18 5" fill="currentColor" stroke="none" />
  </svg>
);

export const CloseIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

export const ImageIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
  </svg>
);

export const SunIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2" />
    <path d="M12 20v2" />
    <path d="m4.93 4.93 1.41 1.41" />
    <path d="m17.66 17.66 1.41 1.41" />
    <path d="M2 12h2" />
    <path d="M20 12h2" />
    <path d="m6.34 17.66-1.41 1.41" />
    <path d="m19.07 4.93-1.41 1.41" />
  </svg>
);

export const MoonIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
  </svg>
);

export const MonitorIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <rect width="20" height="14" x="2" y="3" rx="2" />
    <line x1="8" x2="16" y1="21" y2="21" />
    <line x1="12" x2="12" y1="17" y2="21" />
  </svg>
);

export const MaximizeIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M8 3H5a2 2 0 0 0-2 2v3" />
    <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
    <path d="M3 16v3a2 2 0 0 0 2 2h3" />
    <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
  </svg>
);

export const MinimizeIcon: React.FC<IconProps> = ({ size, className }) => (
  <svg {...base(size, className)}>
    <path d="M8 3v3a2 2 0 0 1-2 2H3" />
    <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
    <path d="M3 16h3a2 2 0 0 1 2 2v3" />
    <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
  </svg>
);
