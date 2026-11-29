export const diagramCopy = {
  packetIp: (address: string) => `IP dst ${address}`,
  packetMac: (device: string) => `MAC dst ${device}`,
  prefix: (value: number) => `/${value}`,
  octet: (value: number) => `.${value}`,
};
