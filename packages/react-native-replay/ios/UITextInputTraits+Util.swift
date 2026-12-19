//
//  UITextInputTraits+Util.swift
//  PostHog
//
//  Created by Manoel Aranda Neto on 21.03.24.
//
//  Ported from posthog-ios 4.5.10 (MIT, (c) PostHog Inc.), PostHog/Replay/UITextInputTraits+Util.swift.
//

#if os(iOS)
    import Foundation
    import UIKit

    private let sensibleTypes: [UITextContentType] = [
        .newPassword, .oneTimeCode, .creditCardNumber,
        .telephoneNumber, .emailAddress, .password,
        .username, .URL, .name, .nickname,
        .middleName, .familyName, .nameSuffix,
        .namePrefix, .organizationName, .location,
        .fullStreetAddress, .streetAddressLine1,
        .streetAddressLine2, .addressCity, .addressState,
        .addressCityAndState, .postalCode,
    ]

    extension UITextInputTraits {
        func isSensitiveText() -> Bool {
            if isSecureTextEntry ?? false {
                return true
            }

            if let contentType = textContentType, let contentType = contentType {
                return sensibleTypes.contains(contentType)
            }

            return false
        }
    }
#endif
