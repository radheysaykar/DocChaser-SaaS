'use client';

import React, { useEffect, useState } from 'react';

interface ViewerTimestampProps {
  isoTimestamp: string;
  fallbackLabel?: string;
}

export default function ViewerTimestamp({
  isoTimestamp,
  fallbackLabel,
}: ViewerTimestampProps) {
  const [formatted, setFormatted] = useState<string>(fallbackLabel || isoTimestamp);

  useEffect(() => {
    const date = new Date(isoTimestamp);
    if (Number.isNaN(date.getTime())) {
      setFormatted(fallbackLabel || isoTimestamp);
      return;
    }

    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const text = new Intl.DateTimeFormat('en-US', {
      timeZone: browserTz,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);

    setFormatted(`${text} (${browserTz})`);
  }, [isoTimestamp, fallbackLabel]);

  return <span>{formatted}</span>;
}