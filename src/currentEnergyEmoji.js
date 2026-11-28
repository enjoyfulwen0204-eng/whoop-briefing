// Current-charge displays share the inclusive low-battery boundary. Morning
// reports describe wake-up charge and retain their existing presentation.
export const currentEnergyEmoji=value=>Number.isFinite(value)&&value<=33?'🪫':'🔋';
