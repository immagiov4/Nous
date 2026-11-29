export const diagramCopy = {
  packetIp: (address: string) => `IP dst ${address}`,
  packetMac: (device: string) => `MAC dst ${device}`,
  nodeAddress: (name: string, address: string) => `${name}\n${address}`,
  portAddress: (address: string) => `.${address.split('.').slice(-2).join('.')}`,
  prefix: (value: number) => `/${value}`,
  octet: (value: number) => `.${value}`,
};
