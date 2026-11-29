export const diagramCopy = {
  packetIp: (address: string) => `IP dst ${address}`,
  packetMac: (device: string) => `MAC dst ${device}`,
  nodeAddress: (name: string, address: string) => `${name}\n${address}`,
  portAddress: (address: string) => `.${address.split('.').slice(-2).join('.')}`,
  regionMembers: (region: string, members: string[]) => `${region}: ${members.join(', ')}`,
  portInRegion: (device: string, address: string, region: string) =>
    `${device}, porta ${address} nella regione ${region}`,
  route: (from: string, to: string) => `Da ${from} a ${to}`,
  decisiveBit: (number: number) => `Bit evidenziato: ${number}`,
  prefixDescription: (prefix: number) => `Prefisso /${prefix}`,
  focus: (name: string) => `In evidenza: ${name}`,
  prefix: (value: number) => `/${value}`,
  octet: (value: number) => `.${value}`,
};
