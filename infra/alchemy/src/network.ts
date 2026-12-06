// Subnet layout for the platform VPC (account stack).

/** 10.0.0.0/16 -> private /20s from the start of the range, public /24s from .240 up. */
export const subnetCidrs = (vpcCidr: string, count: number) => {
  const [base, bits] = vpcCidr.split("/");
  if (bits !== "16") throw new Error(`The platform VPC must be a /16, got ${vpcCidr}.`);
  const [a, b] = base!.split(".");
  return {
    private: Array.from({ length: count }, (_, i) => `${a}.${b}.${i * 16}.0/20`),
    public: Array.from({ length: count }, (_, i) => `${a}.${b}.${240 + i}.0/24`),
  };
};
