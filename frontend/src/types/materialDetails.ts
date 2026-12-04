export type MaterialDetailKind = 'expense' | 'itinerary' | 'hotel_bill' | 'payment_proof' | 'waybill'

interface ItineraryTripDetails {
  date?: string | null
  time?: string | null
  amount?: string | null
  origin?: string | null
  destination?: string | null
  invoiceNumbers?: string[] | null
  orderNumbers?: string[] | null
}

interface ItineraryDetails {
  kind: 'itinerary'
  startDate?: string | null
  endDate?: string | null
  amount?: string | null
  invoiceNumbers?: string[] | null
  orderNumbers?: string[] | null
  trips?: ItineraryTripDetails[] | null
}

export interface PaymentDetails {
  date?: string | null
  amount?: string | null
  description?: string | null
  categoryId?: string | null
}

export interface HotelBillDetails {
  guest?: string | null
  checkIn?: string | null
  checkOut?: string | null
  nights?: number | null
  nightlyRate?: string | null
  total?: string | null
  warnings?: string[]
}

interface ShipmentDetails {
  number?: string | null
  date?: string | null
  time?: string | null
  sender?: string | null
  senderCity?: string | null
  recipient?: string | null
  recipientCity?: string | null
  amount?: string | null
}

export interface WaybillDetails {
  invoiceNumber?: string | null
  invoiceDate?: string | null
  total?: string | null
  shipments?: ShipmentDetails[] | null
}

interface ReceiptDetails extends Omit<PaymentDetails, 'categoryId'> {
  kind: 'expense'
  invoiceNumbers?: string[] | null
  orderNumbers?: string[] | null
}

export type MaterialEdits = ItineraryDetails | ReceiptDetails
  | ({ kind: 'hotel_bill' } & Omit<HotelBillDetails, 'warnings'>)
  | ({ kind: 'payment_proof' } & Omit<PaymentDetails, 'categoryId'>)
  | ({ kind: 'waybill' } & WaybillDetails)
