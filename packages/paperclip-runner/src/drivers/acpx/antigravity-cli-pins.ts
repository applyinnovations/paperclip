// Compiled-in copy of antigravity-cli-distributions.json; antigravity-cli-pins.test.ts
// keeps the two equal. A file read at launch never establishes trust.
export const ANTIGRAVITY_CLI_DISTRIBUTION = {
  version: "1.5.30",
  build: "1.5.30-6546581994995712",
  args: [
    "acp"
  ],
  environment: {
    AGY_CLI_DISABLE_AUTO_UPDATE: "1"
  },
  platforms: {
    "darwin-arm64": {
      executable: "agy",
      closureSha256: "b72a796080302370b146f9b1f7f4f396bfc8176bc1fb1860b3f50ef2c335b1ca",
      entries: [
        {
          path: "agy",
          sha256: "7cd27f5a70f4ac8987f71f63bd46cea9be4eb02eb7782495dce665c7b37adc11",
          size: 278092704,
          executable: true
        }
      ]
    },
    "darwin-x64": {
      executable: "agy",
      closureSha256: "4e539918678b9d19c972f976f47d3320d76ad577df9ded1f4379d83b5006cee8",
      entries: [
        {
          path: "agy",
          sha256: "2dcd2bae87fdf081ae931fcce9069fce545aad230b2be0ba1cc8cd62ba5bfdea",
          size: 291537584,
          executable: true
        }
      ]
    },
    "linux-x64": {
      executable: "agy",
      closureSha256: "7330c0eda76b171104272bcf035ab0209d91a5f4d67e44769d03bb81a9434839",
      entries: [
        {
          path: "agy",
          sha256: "54665b3dac7445b08a0c2807e6db12de03ff5872e3d3adb59f8a0a8b1ead9c78",
          size: 344859624,
          executable: true
        }
      ]
    },
    "linux-arm64": {
      executable: "agy",
      closureSha256: "09df4f53c818b072fb973c5cb15b41a35bdb8544907a8824a365b38afd3d3140",
      entries: [
        {
          path: "agy",
          sha256: "6c4c301c7aaf7387d9dfd79fdee3a6807b7a65834e99b9652be7162e063c29df",
          size: 324162536,
          executable: true
        }
      ]
    }
  }
} as const;

export type AntigravityCliTarget = keyof typeof ANTIGRAVITY_CLI_DISTRIBUTION.platforms;
