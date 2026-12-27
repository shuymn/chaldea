import CoreGraphics

package struct ChromeRegions: Equatable {
    package struct Box: Equatable, Decodable {
        var x, y, width, height: Double

        func contains(_ point: CGPoint) -> Bool {
            CGRect(x: x, y: y, width: width, height: height).contains(point)
        }
    }

    package enum Press {
        case content
        case drag
        case activation
    }

    package var guardsMeasured = false
    package var dragRegions: [Box] = []
    var interactiveRegions: [Box] = []
    var guardedRegions: [Box] = []

    package func press(at point: CGPoint, isKeyWindow: Bool) -> Press {
        let within = { (boxes: [Box]) in boxes.contains { $0.contains(point) } }
        if !isKeyWindow, !guardsMeasured || within(guardedRegions) {
            return .activation
        }
        return within(dragRegions) && !within(interactiveRegions) ? .drag : .content
    }
}

extension ChromeRegions: Decodable {
    private enum Keys: CodingKey {
        case dragRegions, interactiveRegions, guardedRegions, guardsMeasured
    }

    package init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: Keys.self)
        guardsMeasured = try container.decode(Bool.self, forKey: .guardsMeasured)
        dragRegions = try container.decode([Box].self, forKey: .dragRegions)
        interactiveRegions = try container.decode([Box].self, forKey: .interactiveRegions)
        guardedRegions = try container.decode([Box].self, forKey: .guardedRegions)
    }
}
