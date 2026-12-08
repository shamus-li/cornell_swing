const dollars = (digits: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, useGrouping: false })
const whole = dollars(0)
const withCents = dollars(2)

// "$5" for whole dollars and "$7.50" otherwise, or always with cents.
export const formatDollars = (amount: number, cents = !Number.isInteger(amount)) => (cents ? withCents : whole).format(amount)
